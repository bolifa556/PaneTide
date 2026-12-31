"""ACP v1 over private stdio. Only the selected native CLI owns credentials and files."""

import base64
import contextlib
import hashlib
import json
import os
import re
import select
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

IMAGE_LIMIT = 32 * 1024 * 1024
RESIDENT_IMAGES = 6 * 1024 * 1024


# These are vendor-supported ACP v1 launchers, not approximate terminal commands.
PT_AGENTS = globals().get("PT_AGENTS") or json.loads(
    Path(__file__).with_name("agent-registry.json").read_text()
)
ACP_ARGS = {
    k: tuple(spec["args"]) for k, spec in PT_AGENTS.items() if spec["protocol"] == "acp"
}


def _session_id(value, kind):
    # Opaque IDs are passed only as JSON strings and never interpolated into a path.
    if not isinstance(value, str) or not re.fullmatch(
        r"[A-Za-z0-9_.:@-]{1,160}", value
    ):
        raise ValueError("无效的会话编号")
    if kind == "opencode" and not re.fullmatch(r"ses_[A-Za-z0-9_-]{8,100}", value):
        raise ValueError("无效的 OpenCode 会话")
    return value


def read_session(record, kind):
    if record.is_symlink() or record.parent.is_symlink():
        raise ValueError("会话映射路径无效")
    if not record.exists():
        return None
    if not record.is_file() or record.stat().st_size > 160:
        raise ValueError("会话映射无效")
    return _session_id(record.read_text(), kind)


def clean_acp_title(value):
    if not isinstance(value, str):
        return ""
    title = " ".join(value.split())
    # Some providers put Markdown into the auto-generated session name.
    # Keep a single plain label without changing the native transcript.
    title = re.sub(r"^#{1,6} +", "", title)
    title = re.sub(
        r"\*\*([^*]+)\*\*|`([^`]+)`", lambda match: match[1] or match[2], title
    )
    if re.search(
        r"panetide-context|PANETIDE_WORKSPACE|当前通过 PaneTide 工作", title, re.I
    ):
        return ""
    if re.fullmatch(
        r"(?:(?:new|empty) (?:chat|session|conversation)|untitled|新对话|新会话)(?: \d+)?",
        title,
        re.I,
    ):
        return ""
    return "".join(c for c in title if c.isprintable())[:96].strip()


def startup_exit(method, error):
    # Never echo provider errors: some include absolute paths, IDs or headers.
    code = error.get("code")
    data = error.get("data")
    detail = (
        str(data.get("code") if isinstance(data, dict) else "")
        + " "
        + str(error.get("message") or "")
    )
    if re.search("timeout|timed out|deadline exceeded", detail, re.I):
        return 74
    if re.search(
        r"unauthorized|auth(?:entication)?[_ ]required|not logged in|login required|invalid (?:api key|token)|token expired|未登录|需要登录|登录已过期",
        detail,
        re.I,
    ) or (code == -32000 and not detail.strip()):
        return 76
    if re.search(
        r"econnreset|connection (?:reset|refused)|network (?:error|unreachable)|unavailable|temporarily|502|503|504",
        detail,
        re.I,
    ):
        return 84
    if method in ("session/load", "session/resume"):
        if re.search(
            "projectRoot|worktree|current project|workspace|working directory",
            detail,
            re.I,
        ) or (isinstance(data, dict) and data.get("projectRoot")):
            return 80
        if re.search(
            "session[_ ]not[_ ]found|invalid[_ ]session[_ ]identifier|no such session|session .*not found",
            detail,
            re.I,
        ):
            return 77
        return 81
    return 82 if method == "initialize" else 75


def picture_mime(header):
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return "image/webp"
    raise ValueError


@contextlib.contextmanager
def uploaded_image(path, root, budget):
    # A peer can only name an uploaded part from this chat. Walk the leaf
    # directory by descriptor so swapping a link never expands that scope.
    if (
        root is None
        or path.parent.parent != root
        or not re.fullmatch(
            r"(?:[a-f0-9]{32}|pt-[a-f0-9]{24}-[a-f0-9]{16})", path.parent.name
        )
    ):
        raise ValueError
    if os.name == "nt":
        from pt_windows import check_private, open_checked

        check_private(root)
        check_private(path.parent)
        with open_checked(path) as handle:
            info = os.fstat(handle.fileno())
            if not 8 <= info.st_size <= budget:
                raise ValueError
            mime = picture_mime(handle.read(12))
            handle.seek(0)
            yield handle, mime, info.st_size
        return
    directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    base = os.open(root, directory)
    try:
        group = os.open(path.parent.name, directory, dir_fd=base)
        try:
            fd = os.open(
                path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=group
            )
        finally:
            os.close(group)
    finally:
        os.close(base)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_uid != os.getuid()
            or not 8 <= info.st_size <= budget
        ):
            raise ValueError
        mime = picture_mime(handle.read(12))
        handle.seek(0)
        yield handle, mime, info.st_size


def image_chunks(image):
    # 48 KiB is a multiple of three. Only the last block may need padding.
    handle, _, remaining, *offset = image
    handle.seek(offset[0] if offset else 0)
    while remaining:
        size = min(remaining, 48 * 1024)
        data = handle.read(size)
        if len(data) != size:
            raise OSError("图片传输已中断")
        remaining -= size
        yield base64.b64encode(data), not remaining


def image_prompt_parts(request_id, session, images, text):
    # One ACP JSON-RPC line. Only base64 is streamed inside quotes. All
    # variable JSON values, including session and user input, use the encoder.
    def encode(item):
        return json.dumps(item).encode()

    yield b'{"jsonrpc":"2.0","id":' + encode(request_id)
    yield b',"method":"session/prompt","params":{"sessionId":' + encode(session)
    yield b',"prompt":['
    for i, image in enumerate(images):
        if i:
            yield b","
        yield b'{"type":"image","mimeType":' + encode(image[1]) + b',"data":"'
        for block, _ in image_chunks(image):
            yield block
        yield b'"}'
    if text.strip():
        yield b"," + encode(dict(type="text", text=text))
    yield b"]}}\n"


def file_changes(content):
    # Only ACP diff blocks carry authoritative paths and versions. A proposed
    # change can be displayed as applied only after the tool reports success.
    result = []
    budget = 32768
    for block in content:
        if not isinstance(block, dict) or block.get("type") != "diff":
            continue
        path = block.get("path")
        if not isinstance(path, str) or not 0 < len(path) <= 4096:
            continue
        old, new = block.get("oldText") or "", block.get("newText")
        if not isinstance(old, str) or not isinstance(new, str):
            continue
        diff = ""
        clipped = len(old) + len(new) > budget
        if not clipped:
            import difflib

            lines = difflib.unified_diff(
                old.splitlines(), new.splitlines(), path, path, lineterm=""
            )
            diff = "\n".join(lines)
            clipped = len(diff) > budget
        result.append(dict(path=path, diff=diff[:budget], truncated=clipped))
        budget = max(0, budget - len(diff))
    return result


class AcpConversation:
    def __init__(self, child, cwd, record, kind="opencode"):
        self.kind = kind
        self.model = None
        self.tools = {}
        self.images = {}
        self.image_store = None
        self.offsets = {}
        self.can_image = False
        self.upload_root = None
        self.uploads = {}
        self.controls = {}
        self.changing = None
        self.used = None
        self.window = None
        self.child, self.cwd, self.record = child, cwd, record
        self.session = None
        self.approvals = {}
        self.seq = 0
        self.pending = {}
        self.turn = self.receipt = self.started_at = None
        self.client = None
        self.shared = False
        self.intro = ""
        self.initial = ""
        self.message = None
        self.loaded = False
        self.deadline = time.monotonic() + 25
        self.native_title = ""
        self.list_titles = False
        self.list_cwd = cwd
        self.pending_title = False
        self.waiting_model = None
        self.model_request = None
        self.can_resume = False
        self.can_load = False
        self.can_delete = False
        self.first_user = ""
        self.replay_preview = ""

    def title(self, value):
        title = clean_acp_title(value)
        if title and title != self.native_title:
            previous = self.native_title
            self.native_title = title
            self.emit("title", name=title, previous=previous)

    def lookup_title(self):
        # Some providers omit the title and the user's turn from session/load.
        # Ask once for the current directory, never page through other history.
        if self.list_titles and self.list_cwd:
            self.list_titles = False
            self.request("session/list", cwd=self.list_cwd)

    def suggest_title(self, value, images=False):
        if self.native_title:
            return
        title = clean_acp_title(value[:512])
        if title:
            self.title(title[:36] + ("…" if len(title) > 36 else ""))
        elif images:
            self.title("图片对话")

    def emit(self, event, **fields):
        if self.turn and event in ("item", "delta", "working", "done"):
            fields.setdefault("turnId", self.turn)
        print(json.dumps(dict(type=event, **fields), ensure_ascii=False), flush=True)

    def write(self, **fields):
        self.child.stdin.write(
            json.dumps(dict(jsonrpc="2.0", **fields)).encode() + b"\n"
        )
        self.child.stdin.flush()

    def next_id(self, method):
        self.seq += 1
        self.pending[self.seq] = method
        return self.seq

    def request(self, method, **params):
        self.write(id=self.next_id(method), method=method, params=params)

    def prompt(self, msg):
        op = msg.get("op")
        if op == "image":
            request = msg.get("request")
            if not isinstance(request, str) or len(request) > 64:
                return
            key = msg.get("id")
            if not isinstance(key, str):
                return
            path = self.uploads.get(key)
            try:
                with contextlib.ExitStack() as handles:
                    if path:
                        image = handles.enter_context(
                            uploaded_image(path, self.upload_root, IMAGE_LIMIT)
                        )
                    else:
                        image = self.images.get(key)
                        if not image:
                            raise ValueError
                    for block, done in image_chunks(image):
                        self.emit(
                            "image",
                            request=request,
                            mime=image[1],
                            data=block.decode("ascii"),
                            done=done,
                        )
            except (ValueError, OSError):
                self.emit("image", request=request, failed=True)
        elif op == "retryModels" and self.waiting_model:
            self.refresh_models()
        elif op == "configure":
            self.change(msg)
        elif op == "decide":
            if self.client and self.client.decide(msg):
                return
            key = msg.get("id")
            choices = self.approvals.pop(key, None)
            if choices is None:
                return
            ids, options = choices
            index = msg.get("index")
            selected = None
            if (
                type(index) is int
                and 0 <= index < len(ids)
                and any(
                    o["index"] == index and o["allow"] is msg.get("allow")
                    for o in options
                )
            ):
                selected = ids[index]
            result = (
                {"outcome": "selected", "optionId": selected}
                if selected
                else {"outcome": "cancelled"}
            )
            self.write(id=key, result={"outcome": result})
            self.emit("resolved", id=key)
        elif (
            op == "stop"
            and self.turn
            and msg.get("expectedTurnId", self.turn) == self.turn
        ):
            if self.client:
                self.client.clear()
            self.write(method="session/cancel", params={"sessionId": self.session})
        elif (
            op == "send"
            and self.loaded
            and not self.turn
            and not self.changing
            and isinstance(msg.get("text"), str)
            and (msg["text"].strip() or msg.get("files"))
        ):
            files = msg.get("files") or []
            refs = []
            # Validate every descriptor before the first byte goes on the
            # wire. Closing a truncated frame ends this channel, never retries.
            with contextlib.ExitStack() as handles:
                images = []
                try:
                    if not isinstance(files, list) or (files and not self.can_image):
                        raise ValueError
                    for f in files:
                        if (
                            not isinstance(f, dict)
                            or f.get("image") is not True
                            or not isinstance(f.get("path"), str)
                        ):
                            raise ValueError
                        path = Path(f["path"])
                        image = handles.enter_context(
                            uploaded_image(path, self.upload_root, IMAGE_LIMIT)
                        )
                        images.append(image)
                        refs.append((str(uuid.uuid4()), path))
                except (ValueError, OSError):
                    self.emit(
                        "notice",
                        op="send",
                        requestId=msg.get("requestId"),
                        message="无法读取当前对话的图片，附件已保留",
                    )
                    return
                self.message = None
                self.turn = str(uuid.uuid4())
                self.receipt = msg.get("requestId")
                self.started_at = time.monotonic()
                text = msg["text"]
                if self.initial:
                    text = (
                        "<panetide-context>\n"
                        + self.initial
                        + "\n</panetide-context>\n"
                        + text
                    )
                    self.initial = ""
                if images and getattr(self.child, "shared_images", False):
                    # The local router validates and streams the same uploaded
                    # files straight to the provider. No second base64 buffer.
                    self.write(
                        id=self.next_id("session/prompt"),
                        method="panetide/images",
                        params=dict(
                            sessionId=self.session,
                            files=[str(path) for _, path in refs],
                            text=text,
                        ),
                    )
                elif images:
                    for part in image_prompt_parts(
                        self.next_id("session/prompt"), self.session, images, text
                    ):
                        self.child.stdin.write(part)
                    self.child.stdin.flush()
                else:
                    self.request(
                        "session/prompt",
                        sessionId=self.session,
                        prompt=[dict(type="text", text=text)],
                    )
            self.pending_title = not self.native_title
            self.suggest_title(msg["text"], bool(refs))
            for key, path in refs:
                self.uploads[key] = path
            self.emit(
                "item",
                id=str(uuid.uuid4()),
                kind="userMessage",
                sentAt=int(time.time() * 1000),
                requestId=self.receipt,
                text=msg["text"],
                images=[dict(id=key, name=p.name) for key, p in refs] or None,
            )
            self.emit("working")
        else:
            self.emit(
                "notice",
                op=op,
                requestId=msg.get("requestId"),
                message="操作不可用，输入已保留",
            )

    def controls_changed(self):
        self.emit(
            "controls", fields=list(self.controls.values()), saving=bool(self.changing)
        )

    def configure(self, data):
        """ACP configOptions replaces the full list, including withdrawn options."""
        previous = self.controls.copy()
        if isinstance(data.get("configOptions"), list):
            self.controls = {}
            for opt in data["configOptions"]:
                if not isinstance(opt, dict):
                    continue
                name = opt.get("id")
                if not isinstance(name, str) or not 0 < len(name) <= 256:
                    continue
                category = opt.get("category")
                category = category if isinstance(category, str) else ""
                # Match presentation hints only. Send the unmodified config ID back.
                tags = {re.sub("[-_ ]", "", s).lower() for s in (name, category)}
                if tags & {"permission", "permissionmode", "approvalmode"}:
                    field = "permission"
                elif tags & {"thoughtlevel", "reasoningeffort", "effort"}:
                    field = "effort"
                elif "contextwindow" in tags:
                    field = "model_config"
                elif category in ("mode", "model", "model_config", "speed"):
                    field = category
                elif name in ("mode", "model", "speed"):
                    field = name
                else:
                    field = "other"
                current = opt.get("currentValue")
                toggle = opt.get("type") == "boolean"
                if toggle and type(current) is bool:
                    current = str(current).lower()
                    rows = [
                        {"value": "false", "name": "关闭"},
                        {"value": "true", "name": "开启"},
                    ]
                elif opt.get("type") == "select":
                    rows = []
                    for group in opt.get("options") or []:
                        if isinstance(group, dict):
                            rows.extend(group.get("options") or [group])
                else:
                    continue
                self.field(field, name, rows, current, "value", opt.get("name"), toggle)
        for field, plural in (("mode", "Modes"), ("model", "Models")):
            meta = data.get(plural.lower())
            if isinstance(meta, dict) and not any(
                c["field"] == field or c.get("option") == field
                for c in self.controls.values()
            ):
                self.field(
                    field,
                    None,
                    meta.get("available" + plural) or [],
                    meta.get("current" + plural[:-1] + "Id"),
                    "id" if field == "mode" else "modelId",
                )
        if "mode" in self.controls and data.get("currentModeId") is not None:
            control = self.controls["mode"]
            current = data["currentModeId"]
            if any(o["value"] == current for o in control["choices"]):
                self.controls["mode"] = dict(control, value=current)
        model = next(
            (c["value"] for c in self.controls.values() if c["field"] == "model"), None
        )
        if self.model is not None and self.model != model:
            self.used = self.window = None
            self.emit("usage", used=None, size=None)
        self.model = model
        changed = list(previous.items()) != list(self.controls.items())
        if changed:
            self.controls_changed()
        return changed

    def field(self, field, option, rows, current, value_key, title=None, toggle=False):
        choices = {}
        for row in rows:
            if not isinstance(row, dict):
                continue
            value = row.get(value_key)
            if not isinstance(value, str) or not 0 < len(value) <= 2048:
                continue
            name = row.get("name")
            why = row.get("description")
            choice = dict(
                value=value,
                label=name[:160] if isinstance(name, str) and name else value[:160],
                description=why[:500] if isinstance(why, str) else "",
            )
            if field in ("mode", "permission") and re.fullmatch(
                r"yolo|bypass[-_]?permissions|full[-_]?access|auto[-_]?approve[-_]?all|unrestricted|danger[-_]?full[-_]?access",
                value,
                re.I,
            ):
                choice["danger"] = True
            choices[value] = choice
        if not isinstance(current, str) or current not in choices:
            return
        key = "option:" + option if option else field
        # Some Qoder releases expose their default/bypass approval pair via
        # legacy session/set_mode. Change only its presentation, never its wire ID.
        if (
            self.kind == "qoder"
            and field == "mode"
            and any(c.get("danger") for c in choices.values())
            and all(
                c.get("danger")
                or c["value"].lower()
                in (
                    "default",
                    "ask",
                    "acceptedits",
                    "accept-edits",
                    "auto",
                    "dontask",
                    "dont-ask",
                )
                for c in choices.values()
            )
        ):
            field = "permission"
        combined = (
            field == "mode"
            and self.kind == "antigravity"
            and any(
                v.lower().replace("-", "_") in ("accept_edits", "acceptedits", "auto")
                for v in choices
            )
        )
        label = (
            "模式与权限"
            if combined
            else title[:100]
            if isinstance(title, str) and title
            else option
        )
        self.controls[key] = dict(
            key=key,
            field=field,
            option=option,
            title=label,
            combined=combined,
            toggle=toggle,
            value=current,
            choices=list(choices.values()),
        )

    def change(self, msg):
        key = msg.get("field")
        control = self.controls.get(key)
        value = msg.get("value")
        if (
            self.turn
            or self.changing
            or not self.loaded
            or not control
            or not any(row["value"] == value for row in control["choices"])
        ):
            self.emit("notice", op="configure", message="当前选项不可用")
            self.controls_changed()
            return
        if value == control["value"]:
            self.controls_changed()
            return
        self.changing = (key, value)
        self.deadline = time.monotonic() + 22
        if control["option"]:
            params = dict(
                sessionId=self.session, configId=control["option"], value=value
            )
            if control["toggle"]:
                params.update(type="boolean", value=value == "true")
            self.request("session/set_config_option", **params)
        elif key == "mode":
            self.request("session/set_mode", sessionId=self.session, modeId=value)
        elif key == "model":
            self.request("session/set_model", sessionId=self.session, modelId=value)
        self.controls_changed()

    def configured(self, op, result):
        key, value = self.changing
        self.changing = None
        emitted = False
        if isinstance(result, dict) and isinstance(result.get("configOptions"), list):
            emitted = self.configure(result)
        elif (
            isinstance(result, dict)
            and op != "session/set_config_option"
            and key in self.controls
        ):
            self.controls[key]["value"] = value
            self.configure({})
        if (
            not isinstance(result, dict)
            or self.controls.get(key, {}).get("value") != value
        ):
            self.emit(
                "notice", op="configure", message="Agent 未确认修改，请核对当前设置"
            )
        if not emitted:
            self.controls_changed()

    def tool_description(self, tool):
        # Some ACP clients receive only toolCallId at approval time. Keep
        # the short, visible fields for that exact outstanding tool, never
        # the file body, results or the rest of rawInput.
        def text(value, limit=512):
            if not isinstance(value, str):
                return ""
            value = value.strip()
            return value[:limit] + ("…" if len(value) > limit else "")

        previous = self.tools.get(tool.get("toolCallId"), {})
        args = tool.get("rawInput")
        if not isinstance(args, dict):
            args = {}
        title = text(tool.get("title")) or previous.get("title", "")
        target = (
            text(args.get("command"), 32768)
            or text(args.get("file_path"), 4096)
            or text(args.get("filePath"), 4096)
            or text(args.get("path"), 4096)
            or previous.get("target", "")
        )
        return {
            "title": title,
            "target": target,
            "execute": bool(
                args.get("command")
                or tool.get("kind") == "execute"
                or previous.get("execute")
            ),
            "reason": text(args.get("justification"), 2048)
            or previous.get("reason", ""),
            "permission": text(args.get("sandbox_permissions"), 128)
            or previous.get("permission", ""),
        }

    def permission(self, key, p):
        choices = []
        ids = []
        for option in (p.get("options") or [])[:20]:
            kind = option.get("kind")
            if kind not in (
                "allow_once",
                "allow_always",
                "reject_once",
                "reject_always",
            ) or not isinstance(option.get("optionId"), str):
                continue
            label = option.get("name")
            if not isinstance(label, str) or label.strip().lower() in (
                "",
                "allow",
                "allow once",
                "approve",
                "approve once",
                "deny",
                "deny once",
                "reject once",
                "reject",
                "always allow",
                "always deny",
                "always reject",
            ):
                label = {
                    "allow_once": "允许一次",
                    "allow_always": "始终允许",
                    "reject_once": "拒绝一次",
                    "reject_always": "始终拒绝",
                }[kind]
            elif kind == "allow_always" and label.lower().startswith("always allow "):
                label = "始终允许 " + label[len("always allow ") :].strip()
            choices.append(
                dict(
                    label=label[:180],
                    allow=kind.startswith("allow_"),
                    index=len(ids),
                    primary=kind == "allow_once",
                    persistent=kind.endswith("_always"),
                )
            )
            ids.append(option["optionId"])
        if (
            not self.turn
            or not choices
            or key in self.approvals
            or (self.client and key in self.client.pending)
        ):
            self.write(id=key, result={"outcome": {"outcome": "cancelled"}})
            return
        if all(row["allow"] for row in choices):
            choices.insert(0, dict(label="取消", allow=False, index=-1))
        self.approvals[key] = (ids, choices)
        call = p.get("toolCall") or {}
        tool = self.tool_description(call)
        changes = []
        for block in (call.get("content") or [])[:32]:
            if not isinstance(block, dict) or block.get("type") != "diff":
                continue
            before, after = block.get("oldText") or "", block.get("newText")
            if not isinstance(before, str) or not isinstance(after, str):
                continue
            changes.append(
                str(block.get("path") or "")[:1024]
                + "\n- "
                + before[:8192].replace("\n", "\n- ")
                + "\n+ "
                + after[:8192].replace("\n", "\n+ ")
            )
            if sum(map(len, changes)) > 32768:
                break
        title = tool["title"]
        target = tool["target"]
        if target and target not in title:
            title = (title + "\n" + target).strip()
        self.emit(
            "approval",
            id=key,
            title="执行命令"
            if tool["execute"]
            else ("修改文件" if changes else "请求确认"),
            text=title or "工具请求",
            diff="\n".join(changes)[:32768] or None,
            reason=" · ".join(filter(None, (tool["permission"], tool["reason"])))
            or None,
            cwd=None if self.shared else self.cwd,
            toolId=("tool-" + self.turn + "-" + call["toolCallId"])
            if isinstance(call.get("toolCallId"), str)
            else None,
            choices=choices,
        )

    def usage(self, u):
        for k, field in (("size", "window"), ("used", "used")):
            if k not in u:
                continue
            n = u[k]
            setattr(
                self,
                field,
                n if type(n) is int and n >= (0 if k == "used" else 1) else None,
            )
        size = self.window
        # The Neon default working budget differs from the model maximum.
        if (
            self.kind == "antigravity"
            and size == 1048576
            and not os.environ.get("AGY_CLI_AUTO_COMPACT_OVERRIDE")
            and re.fullmatch(
                r"gemini-4-neon(?:[-:/](?:low|medium|high|max|minimal))?",
                str(self.model or ""),
            )
        ):
            size = 512000
        self.emit("usage", used=self.used, size=size)

    def close_images(self):
        if self.image_store is not None:
            self.image_store.close()
            self.image_store = None
        self.images.clear()
        self.offsets.clear()
        self.uploads.clear()

    def picture(self, block, role="imageView"):
        # An inline ACP image may have no retrievable source. Keep one anonymous
        # spool per live session, with offsets into deduplicated content.
        mime = block.get("mimeType")
        data = block.get("data")
        if (
            block.get("type") != "image"
            or mime not in ("image/png", "image/jpeg", "image/gif", "image/webp")
            or not isinstance(data, str)
            or not data
            or len(data) % 4
        ):
            return False
        size = len(data) // 4 * 3 - int(data.endswith("=")) - int(data.endswith("=="))
        if not 8 <= size <= IMAGE_LIMIT:
            return False
        try:
            if picture_mime(base64.b64decode(data[:24], validate=True)) != mime:
                return False
            digest = hashlib.sha256()
            for start in range(0, len(data), 65536):
                digest.update(data[start : start + 65536].encode("ascii"))
            fingerprint = digest.digest()
            handle = self.image_store
            if handle is None:
                private = self.record or self.upload_root
                self.image_store = handle = tempfile.SpooledTemporaryFile(
                    max_size=RESIDENT_IMAGES, dir=private.parent if private else None
                )
            offset = self.offsets.get(fingerprint)
            if offset is None:
                offset = handle.seek(0, os.SEEK_END)
                try:
                    if offset + size > RESIDENT_IMAGES:
                        handle.rollover()
                    for start in range(0, len(data), 65536):
                        handle.write(
                            base64.b64decode(data[start : start + 65536], validate=True)
                        )
                    if handle.tell() != offset + size:
                        raise ValueError
                    handle.flush()
                    self.offsets[fingerprint] = offset
                except (ValueError, OSError):
                    handle.truncate(offset)
                    raise
        except (ValueError, OSError):
            return False
        key = str(uuid.uuid4())
        self.images[key] = (handle, mime, size, offset)
        # Some providers replay the text and each image of a user turn in
        # separate chunks. Keep them under the same bubble as the live turn.
        event = "item"
        item_id = key
        if role == "userMessage":
            if self.message and self.message[0] == role:
                event = "delta"
                item_id = self.message[1]
            else:
                self.message = (role, item_id)
        else:
            self.message = None
        self.emit(
            event,
            id=item_id,
            kind=role,
            text="",
            images=[dict(id=key, name="图像." + mime[6:])],
        )
        return True

    def update(self, u):
        k = u.get("sessionUpdate")
        if k == "session_info_update":
            self.title(u.get("title"))
            return
        # Consume only an explicitly labelled summary, never raw thought chunks.
        if k == "agent_thought_chunk" and self.turn:
            meta = u.get("_meta")
            summary = meta.get("summary") if isinstance(meta, dict) else None
            if isinstance(summary, str) and summary.strip():
                self.emit("thinking", id=str(uuid.uuid4()), turnId=self.turn, text=summary[:240])
            return
        if k == "usage_update":
            self.usage(u)
            return
        if k in ("config_option_update", "current_mode_update"):
            self.configure(u)
            if self.waiting_model and self.model:
                self.ready(self.waiting_model)
            return
        if k == "available_commands_update":
            available = {
                c["name"].lstrip("/"): str(c.get("description") or "")[:180]
                for c in u.get("availableCommands", [])
                if isinstance(c, dict)
                and isinstance(c.get("name"), str)
                and c["name"].strip("/")
            }
            self.emit("commands", commands=list(available), descriptions=available)
            return
        if k == "user_message_chunk" and self.turn:
            return
        if k in ("agent_message_chunk", "user_message_chunk"):
            block = u.get("content", {})
            role = "userMessage" if k.startswith("user") else "agentMessage"
            if self.picture(
                block, role if role == "userMessage" else "imageGeneration"
            ):
                return
            if not self.message or self.message[0] != role:
                self.message = (role, str(uuid.uuid4()))
            value = block.get("text") or "[附件]"
            if role == "userMessage" and self.intro:
                value = value.removeprefix(
                    "<panetide-context>\n" + self.intro + "\n</panetide-context>\n"
                )
            if (
                role == "agentMessage"
                and not self.loaded
                and not self.first_user
                and not self.native_title
                and len(self.replay_preview) < 128
            ):
                self.replay_preview += value[: 128 - len(self.replay_preview)]
            if role == "userMessage" and not self.loaded and not self.native_title:
                if not self.first_user:
                    self.first_user = self.message[1]
                    self.replayed_text = ""
                if self.message[1] == self.first_user and len(self.replayed_text) < 512:
                    self.replayed_text += value[:512]
            if value:
                self.emit("delta", id=self.message[1], kind=role, text=value)
        elif k in ("tool_call", "tool_call_update"):
            self.message = None
            key = u["toolCallId"]
            tool = self.tool_description(u)
            previous = self.tools.get(key, {})
            status = {
                "in_progress": "inProgress",
                "pending": "inProgress",
                "cancelled": "interrupted",
            }.get(u.get("status"), u.get("status")) or previous.get(
                "status", "inProgress"
            )
            tool["status"] = status
            tool["kind"] = u.get("kind") or previous.get("kind")
            detail = ""
            for block in u.get("content") or []:
                content = block.get("content") or {}
                if (
                    block.get("type") == "content"
                    and content.get("type") == "text"
                    and isinstance(content.get("text"), str)
                ):
                    detail = (detail + "\n" + content["text"])[-32769:]
            detail = detail.lstrip("\n") or previous.get("output", "")
            tool["output"] = detail[-32768:]
            changes = file_changes(u.get("content") or []) or previous.get("changes")
            if changes:
                tool["changes"] = changes
            if u.get("status") in ("failed", "completed", "cancelled"):
                self.tools.pop(key, None)
            else:
                self.tools[key] = tool
                if len(self.tools) > 256:
                    self.tools.pop(next(iter(self.tools)))
            title = tool["title"] or tool["target"]
            if changes and status == "completed":
                self.emit(
                    "item",
                    id="tool-" + (self.turn or "history") + "-" + key,
                    kind="fileChange",
                    text="\n".join(row["path"] for row in changes),
                    changes=changes,
                    status=status,
                )
            elif title:
                self.emit(
                    "item",
                    id="tool-" + (self.turn or "history") + "-" + key,
                    kind={"execute": "commandExecution", "search": "webSearch"}.get(
                        tool.get("kind"), "mcpToolCall"
                    ),
                    title=title[:240],
                    action=tool.get("kind"),
                    text=tool["target"]
                    if tool["kind"] == "execute" and tool["target"]
                    else title,
                    status=status,
                    output=tool["output"],
                    truncated=len(detail) > 32768,
                )

            for block in u.get("content") or []:
                if block.get("type") == "content":
                    self.picture(block.get("content") or {})

    def receive(self, msg):
        method = msg.get("method")
        if method:
            p = msg.get("params", {})
            matching = self.session and p.get("sessionId") == self.session
            if (
                self.shared
                and method == "panetide/workspace"
                and not self.loaded
                and isinstance(p.get("cwd"), str)
            ):
                self.list_cwd = p["cwd"]
                if self.client:
                    self.client.virtual = Path(p["cwd"])
            elif (
                matching
                and self.client
                and method in self.client.methods
                and "id" in msg
            ):
                self.client.handle(method, msg["id"], p)
            elif matching and method == "session/update":
                self.update(p["update"])
            elif matching and method == "session/request_permission" and "id" in msg:
                self.permission(msg["id"], p)
            elif "id" in msg:
                self.write(
                    id=msg["id"],
                    error={"code": -32601, "message": "Unsupported client request"},
                )
            return
        op = self.pending.pop(msg.get("id"), None)
        if not op:
            return
        r = msg.get("result")
        if op == "refresh_models":
            self.model_request = None
            if not self.waiting_model:
                return
            if isinstance(r, dict) and r.get("sessionId", self.session) == self.session:
                self.configure(r)
                if self.model:
                    self.ready(self.waiting_model)
                    return
            self.pause_models()
            return
        if op in ("session/set_config_option", "session/set_mode", "session/set_model"):
            self.configured(op, r)
            return
        if op == "session/list":
            rows = r.get("sessions") if isinstance(r, dict) else None
            if isinstance(rows, list):
                for row in rows:
                    if isinstance(row, dict) and row.get("sessionId") == self.session:
                        self.title(row.get("title"))
                        break
            return
        if op == "session/prompt":
            if self.client:
                self.client.clear()
            for key in self.approvals:
                self.emit("resolved", id=key)
            self.approvals.clear()
            self.tools.clear()
            if r is None:
                self.emit(
                    "notice",
                    op="send",
                    requestId=self.receipt,
                    uncertain=True,
                    message="请求未确认，请检查 Agent 登录和模型设置",
                )
            else:
                self.emit("accepted", requestId=self.receipt)
            reason = (r or {}).get("stopReason", "unconfirmed")
            status = {"end_turn": "completed", "cancelled": "interrupted"}.get(
                reason, "failed" if r is None else "interrupted"
            )
            self.emit(
                "item",
                id="end:" + str(self.turn),
                kind="turnEnd",
                text="",
                status=status,
                completedAt=int(time.time()),
                durationMs=int(1000 * (time.monotonic() - self.started_at))
                if self.started_at
                else None,
            )
            self.emit("done", status=status, reason=reason)
            if self.pending_title and status == "completed":
                self.lookup_title()
            self.pending_title = False
            self.turn = self.receipt = self.started_at = None
            self.message = None
            return
        if not isinstance(r, dict):
            error = msg.get("error")
            reason = startup_exit(op, error if isinstance(error, dict) else {})
            self.emit(
                "startupFailure",
                op=op,
                rpcCode=error.get("code")
                if isinstance(error, dict) and type(error.get("code")) is int
                else None,
            )
            raise SystemExit(reason)
        if op == "initialize":
            caps = r.get("agentCapabilities") or {}
            self.can_image = (caps.get("promptCapabilities") or {}).get("image") is True
            supported = caps.get("sessionCapabilities") or {}
            self.list_titles = "list" in supported
            self.can_load = bool(caps.get("loadSession")) or "load" in supported
            self.can_resume = isinstance(supported.get("resume"), dict)
            self.can_delete = isinstance(supported.get("delete"), dict)
            if r.get("protocolVersion") != 1:
                raise ValueError()
            # Session creation may contact a provider and fetch model data.
            # It is a separate step from the local protocol handshake.
            self.deadline = time.monotonic() + 90
            params = dict(cwd=self.cwd, mcpServers=[])
            if self.record is not None and not self.session:
                self.session = read_session(self.record, self.kind)
            if self.session:
                if self.can_load:
                    self.request("session/load", sessionId=self.session, **params)
                elif "resume" in supported:
                    self.request("session/resume", sessionId=self.session, **params)
                else:
                    raise SystemExit(83)
            else:
                self.request("session/new", **params)
        else:
            if op == "session/new":
                self.initial = self.intro
                session = _session_id(r["sessionId"], self.kind)
                if self.record is None:
                    self.emit("ready", thread=session)
                else:
                    with tempfile.NamedTemporaryFile(
                        mode="w", dir=self.record.parent, delete=False
                    ) as file:
                        file.write(session)
                    try:
                        os.link(file.name, self.record)
                    finally:
                        os.unlink(file.name)
                self.session = session
            elif r.get("sessionId", self.session) != self.session:
                raise SystemExit(77)
            self.title(r.get("title"))
            self.configure(r)
            # This provider can return an otherwise successful session/new
            # containing only the mode when its model service times out. A
            # first prompt then fails as a normal answer. Keep the session ID
            # for reconnect, and leave the draft unsent in this case.
            if (
                self.kind == "antigravity"
                and not r.get("models")
                and self.model is None
                and {c["field"] for c in self.controls.values()} == {"mode"}
            ):
                self.waiting_model = op
                self.deadline = time.monotonic() + 2
                self.emit("modelsPending", state="loading")
                return
            self.ready(op)

    def pause_models(self):
        # A late update still completes this session. Until then keep the
        # transcript, execution context and pending draft in the same process.
        if self.model_request is not None:
            self.pending.pop(self.model_request, None)
            self.model_request = None
        self.deadline = float("inf")
        self.emit(
            "modelsPending", state="unavailable" if self.can_resume else "restart"
        )

    def refresh_models(self):
        if not self.waiting_model or self.loaded or self.model_request is not None:
            return
        if not self.can_resume:
            self.pause_models()
            return
        self.model_request = self.next_id("refresh_models")
        self.deadline = time.monotonic() + 24
        self.emit("modelsPending", state="loading")
        self.write(
            id=self.model_request,
            method="session/resume",
            params=dict(sessionId=self.session, cwd=self.cwd, mcpServers=[]),
        )

    def ready(self, op):
        self.waiting_model = None
        if self.model_request is not None:
            self.pending.pop(self.model_request, None)
            self.model_request = None
        self.loaded = True
        if self.first_user:
            self.suggest_title(self.replayed_text)
            self.replayed_text = ""
        self.message = None
        self.emit(
            "loaded",
            resumeOnly=op == "session/resume",
            imageInput=self.can_image,
            capabilities=dict(
                images=self.can_image,
                recoverable=self.can_load and bool(self.session),
                nativeDelete=self.can_delete or self.kind == "antigravity",
            ),
        )

        if op != "session/new" and not self.native_title:
            self.lookup_title()
            # On older Qoder conversations only the reply may be replayed.
            # Never prefer this preview over a user's prompt or a native title.
            if self.replay_preview and not self.first_user:
                line = self.replay_preview.strip().splitlines()
                if line:
                    self.suggest_title(line[0].strip("#* "))
        self.replay_preview = ""

    def run(self):
        self.request(
            "initialize",
            protocolVersion=1,
            clientCapabilities={
                "session": {"configOptions": {"boolean": {}}},
                **(
                    {
                        "fs": {"readTextFile": True, "writeTextFile": True},
                        "terminal": True,
                    }
                    if self.client
                    else {}
                ),
            },
            clientInfo=dict(name="panetide", version="0.37.0"),
        )
        agent = self.child.stdout.fileno()
        parts = {agent: bytearray(), 0: bytearray()}
        if os.name == "nt":
            from pt_windows import PipeReader

            pipes = PipeReader(agent, 0)
        while True:
            timeout = (
                None
                if (self.loaded and not self.changing) or self.deadline == float("inf")
                else max(0, self.deadline - time.monotonic())
            )
            fds = self.client.watch() if self.client else []
            if self.client and self.client.running():
                timeout = min(timeout, 0.25) if timeout is not None else 0.25
            ready = (
                pipes.wait(timeout)
                if os.name == "nt"
                else select.select([agent, 0, *fds], [], [], timeout)[0]
            )
            if self.client:
                self.client.poll()
            if time.monotonic() >= self.deadline:
                if self.waiting_model:
                    if self.model_request is None:
                        self.refresh_models()
                    else:
                        self.pause_models()
                elif not self.loaded:
                    self.emit(
                        "startupFailure",
                        op=next(iter(self.pending.values()), "initialize"),
                    )
                    raise TimeoutError
                if self.changing:
                    self.changing = None
                    self.pending = {
                        k: v
                        for k, v in self.pending.items()
                        if v
                        not in (
                            "session/set_mode",
                            "session/set_config_option",
                            "session/set_model",
                        )
                    }
                    self.controls_changed()
                    self.emit(
                        "notice",
                        op="configure",
                        message="设置确认超时，已保留原选项，请重试",
                    )
            for fd in ready:
                if fd not in parts:
                    continue
                data = pipes.read(fd) if os.name == "nt" else os.read(fd, 65536)
                if not data:
                    if fd == agent:
                        self.emit(
                            "startupFailure",
                            op="process"
                            if self.loaded
                            else next(iter(self.pending.values()), "process"),
                        )
                        raise SystemExit(85 if self.loaded else 78)
                    return
                buf = parts[fd]
                buf.extend(data)
                # ACP output capabilities are independent of image input.
                limit = 44 if fd == agent else 8
                if len(buf) > limit * 1024 * 1024:
                    raise ValueError
                if b"\n" not in data:
                    continue
                while (end := buf.find(10)) >= 0:
                    if end == len(buf) - 1:
                        line = buf
                        parts[fd] = buf = bytearray()
                    else:
                        line = buf[:end]
                        del buf[: end + 1]
                    if line and not line.isspace():
                        (self.prompt if fd == 0 else self.receive)(json.loads(line))
                    del line


def control_call(session, pending, deadline, method, **params):
    proc = session.child
    session.request(method, **params)
    updated = None
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError
        if b"\n" not in pending:
            if os.name == "nt":
                from pt_windows import PipeReader

                if not hasattr(session, "reader"):
                    session.reader = PipeReader(proc.stdout)
                if not session.reader.wait(left):
                    raise TimeoutError
                part = session.reader.read(proc.stdout.fileno())
            else:
                if not select.select([proc.stdout], [], [], left)[0]:
                    raise TimeoutError
                part = os.read(proc.stdout.fileno(), 65536)
            if not part or len(pending) + len(part) > 2**20:
                raise ValueError
            pending.extend(part)
            continue
        end = pending.index(10)
        line = bytes(pending[:end])
        del pending[: end + 1]
        if not line.strip():
            continue
        msg = json.loads(line)
        if "method" in msg:
            if (
                method == "session/set_config_option"
                and msg["method"] == "session/update"
            ):
                params_in = msg.get("params") or {}
                update = params_in.get("update") or {}
                if (
                    params_in.get("sessionId") == params["sessionId"]
                    and update.get("sessionUpdate") == "config_option_update"
                ):
                    updated = update
            if "id" in msg:
                session.write(
                    id=msg["id"],
                    error={
                        "code": -32601,
                        "message": "Unsupported during setup",
                    },
                )
            continue
        if msg.get("id") != session.seq:
            continue
        if "error" in msg:
            if startup_exit(method, msg["error"]) == 76:
                raise PermissionError
            raise ValueError
        if "result" not in msg or (
            msg["result"] is not None and not isinstance(msg["result"], dict)
        ):
            raise ValueError
        result = msg.get("result") or {}
        return updated if updated and "configOptions" not in result else result


def erase_acp(params, session_id, local=False):
    # No history search, title matching, shell interpolation or fallback to
    # session/new. Both native clients must confirm this exact mapped ID.
    kind = params.get("agent")
    if kind not in ACP_ARGS or kind == "dsh" or not session_id:
        raise SystemExit("无法确认此 Agent 的原生记录，请仅从 PaneTide 移除")
    exe = params["executable"]
    cwd = params.get("cwd") or os.fspath(Path.home())
    if not os.path.isdir(cwd):
        raise SystemExit("原工作目录不可用，请恢复后再试")
    sid = _session_id(session_id, kind)
    env = dict(
        os.environ,
        PANETIDE_TERMINAL=str(uuid.UUID(params["id"])),
        PANETIDE_ROUTE=str(uuid.uuid4()),
    )
    if not local:
        env["PATH"] = tool_path()  # noqa: F821
    env.pop("CODEX_THREAD_ID", None)
    if params.get("published"):
        env["PANETIDE_ACP_SESSION"] = sid
        env["PANETIDE_ACP_WORKSPACE"] = hashlib.sha256(
            json.dumps(params["workspaceScope"]).encode()
        ).hexdigest()
    if kind == "antigravity":
        if str(uuid.UUID(sid)) != sid:
            raise ValueError

        def clean(*args):
            proc = subprocess.run(
                [exe, *args],
                stdin=subprocess.DEVNULL,
                cwd=cwd,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=23,
            )
            if proc.returncode or len(proc.stdout) > 65536:
                raise ValueError
            return proc.stdout.decode(errors="replace")

        if params.get("published"):
            if clean("panetide-clean", sid).strip() != "deleted":
                raise ValueError
        else:
            preview = clean("conversations", "clean", "--dry-run", sid)
            matched = re.findall(r"(?m)^\s*([a-f0-9-]{36})[ \t]", preview)
            if matched != [sid] or "Matched 1 conversation(s)" not in preview:
                raise ValueError
            if "Deleted 1 conversation(s)" not in clean(
                "conversations", "clean", "--yes", sid
            ):
                raise ValueError
        return
    with subprocess.Popen(
        [exe, *ACP_ARGS[kind]],
        env=env,
        cwd=cwd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as proc:
        try:
            deadline = time.monotonic() + 25
            client = AcpConversation(proc, cwd, None, kind)
            buf = bytearray()
            init = control_call(
                client,
                buf,
                deadline,
                "initialize",
                protocolVersion=1,
                clientCapabilities={},
            )
            capabilities = (init.get("agentCapabilities") or {}).get(
                "sessionCapabilities"
            ) or {}
            if init.get("protocolVersion") != 1 or not isinstance(
                capabilities.get("delete"), dict
            ):
                raise SystemExit("当前版本不支持原生删除，请仅从 PaneTide 移除")
            result = control_call(
                client, buf, deadline, "session/delete", sessionId=sid
            )
            if (
                result.get("sessionId", sid) != sid
                or result.get("success") is False
                or result.get("deleted") is False
            ):
                raise ValueError
        finally:
            with contextlib.suppress(OSError):
                proc.stdin.close()
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                proc.kill()


def delete_native_acp(params, session_id, local=False):
    try:
        erase_acp(params, session_id, local)
    except (TimeoutError, subprocess.TimeoutExpired):
        raise SystemExit("未及时收到原生删除结果，请核对记录后重试") from None
    except (
        ValueError,
        TypeError,
        KeyError,
        AttributeError,
        OSError,
        subprocess.SubprocessError,
    ):
        raise SystemExit(
            "未能确认原生删除，已保留对话关联。请检查 Agent 或仅从 PaneTide 移除"
        ) from None


if __name__ == "__main__" and sys.argv[1:] == ["panetide-erase"]:
    params = json.load(sys.stdin)
    delete_native_acp(params, params["thread"], True)
    print("deleted")
    sys.exit(0)


def serve_acp(params, local=False):
    kind = params.get("agent")
    if kind not in ACP_ARGS:
        raise ValueError
    env = dict(
        os.environ,
        PATH=os.environ.get("PATH", os.defpath) if local else tool_path(),  # noqa: F821 - supplied by the SSH runtime bundle
        PANETIDE_TERMINAL=params["id"],
        PANETIDE_ROUTE=params["owner"],
    )
    env.pop("CODEX_THREAD_ID", None)
    record = None if local else _agent_key(params["id"], kind)  # noqa: F821
    existing = read_session(record, kind) if record else None
    if params.get("restoreOnly") and not existing and not params.get("thread"):
        raise SystemExit(77)
    env.pop("PANETIDE_ACP_WORKSPACE", None)
    env.pop("PANETIDE_ACP_SESSION", None)
    if not local and params.get("published"):
        scope = params.get("workspaceScope") or ["folder", params["cwd"]]
        env["PANETIDE_ACP_WORKSPACE"] = hashlib.sha256(
            json.dumps(scope).encode()
        ).hexdigest()
        if existing:
            env["PANETIDE_ACP_SESSION"] = existing
    session = AcpConversation(None, params["cwd"], record, kind)
    session.session = existing
    return run_acp_process(session, params, env, local)


def run_acp_process(session, params, env, local):
    kind = session.kind
    args = ACP_ARGS[kind]
    variable = PT_AGENTS[kind].get("sessionEnv")
    pool = (
        acp_connection(params, env, args, variable, local)  # noqa: F821
        if "acp_connection" in globals() and variable
        else contextlib.nullcontext((None, args))
    )
    with pool as (stream, args), contextlib.ExitStack() as stack:
        child = stream or stack.enter_context(
            subprocess.Popen(
                [params["executable"], *args],
                cwd=params["cwd"],
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
        )
        try:
            session.child = child
            session.intro = params.get("context", "")
            session.shared = params.get("published", False)
            if session.shared:
                session.list_cwd = None
            if not params.get("remoteWorkspace") and "AcpWorkspace" in globals():
                session.client = AcpWorkspace(session, env)  # noqa: F821 - provided in the embedded client
            if local and env.get("PANETIDE_CLI"):
                session.upload_root = Path(env["PANETIDE_CLI"]).parent / "attachments"
            elif not local:
                session.upload_root = (
                    Path.home() / ".panetide/tmp/uploads" / str(uuid.UUID(params["id"]))
                )
            if local and params.get("thread") and not session.session:
                session.session = _session_id(params["thread"], kind)
            try:
                session.run()
            finally:
                if session.client:
                    session.client.clear(False)
                session.close_images()
        finally:
            if not stream:
                with contextlib.suppress(OSError):
                    child.stdin.close()
                try:
                    child.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    child.kill()


if __name__ == "__main__" and sys.argv[1:] == ["panetide-station"]:
    try:
        serve_acp(json.loads(os.environ.pop("PANETIDE_BOOT")), True)
    except PermissionError:
        sys.exit(86)
    except TimeoutError:
        sys.exit(74)
    except (ValueError, KeyError, TypeError, OSError):
        sys.exit(75)

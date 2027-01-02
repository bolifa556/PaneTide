"""Attach a newly created, verified native thread via the selected CLI's public RPC."""

import json
import subprocess
import sys
import threading
import uuid
from pathlib import Path


def link(exe, thread, project, bundle=None):
    action = project.get("action", "link")
    thread = str(uuid.UUID(thread)) if thread != "-" else None
    cmd = [exe, "app-server"]
    checking = project.get("checkOnly") is True
    parent = None
    if "child" in project:
        parent = thread
        thread = str(uuid.UUID(project["child"]))
        if (
            action != "delete"
            or not parent
            or parent == thread
            or not uuid.UUID(thread).int
        ):
            raise RuntimeError("侧聊关联无效")
    if action == "delete":
        import base64
        import gzip
        import os
        import stat

        if not thread:
            raise RuntimeError("对话编号无效")
        if not bundle and "terminal_folder" in globals():
            bundle = sys.argv[2]
        if not bundle:
            raise RuntimeError("缺少本机连接组件")
        # One deletion implementation, including tree verification, for both
        # the private daemon and the stdio transport. Never open a second
        # writer just because the daemon could not be reached.
        request = dict(remove=thread, checkOnly=checking, parent=parent)
        if os.name != "nt":
            version = subprocess.run(
                [exe, "app-server", "daemon", "version"],
                capture_output=True,
                stdin=subprocess.DEVNULL,
                timeout=8,
            )
            if version.returncode and not (
                b"connect" in version.stderr.lower()
                and (
                    b"no such file" in version.stderr.lower()
                    or b"connection refused" in version.stderr.lower()
                )
            ):
                raise RuntimeError("无法验证 Codex 后台")
            info = json.loads(version.stdout) if not version.returncode else {}
            if info.get("status") == "running":
                socket = Path(info["socketPath"]).resolve(strict=True)
                st = socket.stat()
                if (
                    not stat.S_ISSOCK(st.st_mode)
                    or st.st_uid != os.getuid()
                    or st.st_mode & 0o077
                ):
                    raise RuntimeError("无法验证 Codex 后台")
                request["socket"] = str(socket)
            elif version.returncode == 0 and info.get("status") not in (
                "stopped",
                "notRunning",
            ):
                raise RuntimeError("无法验证 Codex 后台")
        if "socket" not in request:
            request.update(stdio=True, executable=exe)
        sibling = Path(exe).parent / ".panetide-node"
        node = str(sibling) if sibling.is_file() else "node"
        # Keep the JS bundle off command lines (especially Windows' 32K limit).
        response = subprocess.run(
            [
                node,
                "--input-type=commonjs",
                "-",
                "panetide-remove",
                json.dumps(request),
            ],
            cwd=Path.home(),
            input=gzip.decompress(base64.b64decode(bundle)),
            capture_output=True,
            env={k: v for k, v in os.environ.items() if not k.startswith("NODE_")},
            timeout=15,
        )
        result = json.loads(response.stdout or b"{}")
        if result.get("error") == "referenced":
            raise RuntimeError("独立分支仍在使用这段历史")
        if result.get("error") == "busy":
            raise RuntimeError("对话或侧聊仍在运行")
        if (
            response.returncode
            or result.get("checked" if checking else "removed") != thread
        ):
            raise RuntimeError("原生记录未确认删除")
        return thread
    proc = subprocess.Popen(
        cmd,
        cwd=Path.home(),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    seq = 0

    def call(method, params):
        nonlocal seq
        seq += 1
        req = dict(method=method, params=params)
        if method != "initialized":
            req["id"] = seq
        proc.stdin.write(json.dumps(req).encode() + b"\n")
        proc.stdin.flush()
        if "id" not in req:
            return
        for _ in range(128):
            line = proc.stdout.readline(4 * 1024 * 1024)
            if not line:
                raise TimeoutError()
            msg = json.loads(line)
            if msg.get("id") == seq:
                if "error" in msg:
                    raise RuntimeError(
                        method + " · " + msg["error"].get("message", "请求失败")[:180]
                    )
                return msg["result"]
        raise RuntimeError(method)

    # Works in worker threads and Windows processes without SIGALRM.
    deadline = threading.Timer(12, proc.kill)
    deadline.daemon = True
    deadline.start()
    try:
        call(
            "initialize",
            dict(
                clientInfo=dict(name="panetide", version="1"),
                capabilities=dict(experimentalApi=True),
            ),
        )
        call("initialized", {})
        if action == "rename":
            call("thread/name/set", dict(threadId=thread, name=project["name"]))
            return thread
        if action in ("archive", "unarchive"):
            call("thread/" + action, dict(threadId=thread))
            return thread
        if action == "move":
            pid = str(uuid.UUID(project["id"])) if project.get("id") else ""
            call("thread/metadata/update", dict(threadId=thread, projectId=pid))
            return thread
        if action in ("update", "remove"):
            pid = str(uuid.UUID(project["id"]))
            current = call("project/read", dict(projectId=pid))["project"]
            existing_paths = [r["path"] for r in current["roots"]]
            if (
                current["name"] != project["expected"]
                or min(existing_paths, default="") != project["before"]
            ):
                raise RuntimeError("项目已在其他窗口更改，请刷新后重试")
            if action == "remove":
                call("project/delete", dict(projectId=pid))
            else:
                if "path" in project:
                    raise RuntimeError("项目工作区已固定，请新建项目")
                call("project/update", dict(projectId=pid, name=project["name"]))
            return pid
        root = project.get("path")
        key = project["id"].removeprefix("local-")
        candidates = []
        cursor = None
        for _ in range(0 if project.get("scoped") else 100):
            page = call("project/list", dict(cursor=cursor, limit=100))
            for item in page["data"]:
                if item["id"] == key:
                    candidates = [item["id"]]
                    break
                if root and any(r["path"] == root for r in item["roots"]):
                    candidates.append(item["id"])
            cursor = page.get("nextCursor")
            if not cursor or candidates == [key]:
                break
        if len(candidates) == 1:
            pid = candidates[0]
        else:
            payload = dict(
                name=project["name"],
                idempotencyKey="panetide-" + key,
                roots=[dict(path=root)] if root else [],
            )
            pid = call("project/create", payload)["project"]["id"]
        if thread:
            call("thread/metadata/update", dict(threadId=thread, projectId=pid))
        return pid
    finally:
        deadline.cancel()
        proc.stdin.close()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


if __name__ == "__main__" and "terminal_folder" not in globals():
    try:
        payload = json.load(sys.stdin)
        print(
            link(
                sys.argv[1],
                sys.argv[2],
                payload,
                payload.pop("_starter", None),
            )
        )
    except RuntimeError as err:
        sys.exit(str(err))
    except TimeoutError:
        sys.exit("Codex 响应超时，请刷新确认结果")

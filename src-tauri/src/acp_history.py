"""Optional native projections for the one session already bound to this worker.

No discovery, global memories, request blobs or stored approvals. Never look under
a public provider's home. ACP and the existing journal remain authoritative when
a provider changes its representation or no safe projection is available.
"""

import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import uuid
from pathlib import Path


def history_path(root, *parts):
    # Never follow links supplied by a transcript, or scan a sibling project.
    if not root.is_absolute() or root.is_symlink():
        return
    p = root
    for part in parts:
        if Path(part).name != part or part in ("", ".", ".."):
            return
        p /= part
        if p.is_symlink():
            return
    if p.is_file() and (os.name == "nt" or p.stat().st_uid == os.getuid()):
        return p


def public_text(blocks):
    if isinstance(blocks, str):
        return blocks
    if not isinstance(blocks, list):
        return ""
    return "\n".join(
        b["text"]
        for b in blocks
        if isinstance(b, dict)
        and b.get("type") == "text"
        and isinstance(b.get("text"), str)
    )


def history_key(text):
    return hashlib.sha256(text.strip().replace("\r\n", "\n").encode()).hexdigest()


def public_history(rows, session=""):
    # Restrict the IPC shape to text shown in a transcript, never unknown
    # sidecar/metadata fields from a native file.
    turn = None
    for i, (kind, text, checkpoint) in enumerate(rows):
        if not text or not text.strip():
            continue
        key = "native:" + session + ":" + str(i)
        if kind == "userMessage" or turn is None:
            turn = key
        item = dict(kind=kind, id=key, turnId=turn, text=text, replayed=True)
        if kind == "contextCompaction":
            item.update(
                text="压缩上下文",
                status="completed",
                output=text,
                checkpoint=checkpoint,
            )
        if len(json.dumps(item, ensure_ascii=False).encode()) > 800000:
            raise ValueError("native entry cannot be represented in one packet")
        yield item


# This SDK is optional. Resolve only alongside the selected installation, never
# via a project's node_modules or a dynamic module path supplied by the model.
QODER_VIEWS = r"""
const [entry,id,dir]=process.argv.slice(1)
import(require('node:url').pathToFileURL(entry).href).then(async sdk=>{
  for(const view of ['historical','runtime']){
    const entries=await sdk.getSessionMessages(id,{dir,view})
    for(const e of entries){
      if(e.session_id!==id||!['user','assistant'].includes(e.type)||e.parent_agent_id)continue
      const c=e.message?.content
      const text=typeof c==='string'?c:Array.isArray(c)?c.filter(x=>x.type==='text').map(x=>x.text).join('\n'):''
      if(text)process.stdout.write(JSON.stringify([view,e.uuid,e.type,text])+'\n')
    }
  }
}).catch(()=>process.exit(1))
"""


def qoder_views(exe, cwd, sid):
    node = shutil.which("node")
    binary = Path(exe).resolve()
    scope = next(
        (
            p
            for p in binary.parents
            if p.name == "@qodercn-ai" and p.parent.name == "node_modules"
        ),
        None,
    )
    if not node or not scope:
        return
    entry = history_path(scope, "qodercn-agent-sdk", "dist", "index.js")
    if not entry:
        return
    data = subprocess.run(
        [node, "-e", QODER_VIEWS, "--", str(entry), sid, str(cwd)],
        cwd=Path.home(),
        stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        timeout=4,
        check=False,
    )
    if data.returncode:
        return
    views = {"historical": [], "runtime": []}
    for line in data.stdout.splitlines():
        view, key, role, text = json.loads(line)
        views[view].append((key, role, text))
    history = views["historical"]
    live = views["runtime"]
    if not history or not live:
        return
    keys = {k: i for i, (k, _, _) in enumerate(history)}
    new = [
        (i, text)
        for i, (k, role, text) in enumerate(live)
        if k not in keys and role == "user"
    ]
    rows = [
        ("userMessage" if role == "user" else "agentMessage", text, None)
        for _, role, text in history
    ]
    if len(new) == 1:
        pos, summary = new[0]
        # The common suffix is already present after the marker. Earlier
        # retained messages are references to existing public history items.
        tail = 0
        while (
            tail < min(len(live) - pos - 1, len(history))
            and history[-tail - 1][0] == live[-tail - 1][0]
        ):
            tail += 1
        kept = [
            history_key(text) for k, _, text in live[: len(live) - tail] if k in keys
        ]
        rows.insert(
            len(rows) - tail,
            (
                "contextCompaction",
                summary,
                dict(kind="qoder", complete=True, keep=kept, position=pos),
            ),
        )
    return rows


def message_chain(file, sid, cwd, kind):
    # Claude/Qoder retain obsolete branches in the same JSONL. Walk only
    # the leaf's parent links, crossing the *logical* edge for history.
    records = {}
    latest = None
    with file.open(encoding="utf8") as stream:
        for line in stream:
            if not line.strip():
                continue
            row = json.loads(line)
            key = row.get("uuid")
            if (
                not key
                or row.get("isSidechain")
                or row.get("parentAgentId")
                or row.get("sessionId", row.get("session_id")) != sid
                or row.get("type")
                not in ("user", "assistant", "system", "attachment", "progress")
            ):
                continue
            records[key] = row
            if row["type"] in ("user", "assistant"):
                latest = key
    lineage = []
    visited = set()
    while latest:
        if latest in visited or latest not in records:
            return []
        visited.add(latest)
        row = records[latest]
        lineage.append(row)
        latest = row.get("parentUuid")
        if row.get("subtype") == "compact_boundary":
            latest = row.get("logicalParentUuid") or latest
    rows = []
    boundary = None
    for row in reversed(lineage):
        if row.get("cwd") and Path(row["cwd"]).resolve() != cwd:
            return []
        if row.get("subtype") == "compact_boundary":
            boundary = row
            continue
        if row["type"] not in ("user", "assistant") or row.get("isApiErrorMessage"):
            continue
        body = row.get("message") or {}
        text = public_text(body.get("content")) if isinstance(body, dict) else ""
        if row.get("isCompactSummary"):
            if boundary and text:
                cp = {"kind": kind}
                # A preserved segment requires the SDK or ACP projection;
                # never claim that the summary alone replaced the prefix.
                if not (boundary.get("compactMetadata") or {}).get("preservedSegment"):
                    cp.update(complete=True, keep=[], position=0)
                rows.append(("contextCompaction", text, cp))
            boundary = None
        elif text and not row.get("isMeta") and not row.get("isCompactionPrefix"):
            rows.append(
                ("userMessage" if row["type"] == "user" else "agentMessage", text, None)
            )
    return rows


def ag_transcript(file, sid):
    # Only consume explicitly public transcript roles. Other AG surfaces and
    # proprietary database records are deliberately outside this reader.
    rows = []
    with file.open(encoding="utf8") as stream:
        for line in stream:
            if not line.strip():
                continue
            row = json.loads(line)
            if row.get("conversationId", sid) != sid:
                return []
            body = row.get("message")
            if not isinstance(body, dict):
                body = row
            role = body.get("role")
            if role not in ("user", "assistant", "model") or row.get("hidden"):
                continue
            text = public_text(body.get("content", body.get("text")))
            if text:
                rows.append(
                    ("userMessage" if role == "user" else "agentMessage", text, None)
                )
    return rows


def oc_transcript(file, sid, cwd):
    # OpenCode 2.6's ACP load already paginates message.list. This read-only
    # fallback is for a resume without replay. Never open a server, consult
    # the pending inbox, or serialize provider-native encrypted checkpoints.
    db = sqlite3.connect(file.as_uri() + "?mode=ro", uri=True, timeout=0.15)
    try:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("BEGIN")
        row = db.execute(
            "SELECT directory,revert FROM session_v2 WHERE id=?", (sid,)
        ).fetchone()
        if not row or row[1] or Path(row[0]).resolve() != cwd:
            return []
        # 2.6 stores streamed text in session_part, ahead of legacy
        # inline content. Ignore unseen queue entries and reasoning parts.
        parts = {}
        for key, text in db.execute(
            "SELECT message_id,data FROM session_part WHERE session_id=? AND type='text' ORDER BY message_id,ordinal",
            (sid,),
        ):
            parts.setdefault(key, []).append(json.loads(text))
        rows = []
        indices = {}
        for key, kind, data in db.execute(
            "SELECT id,type,data FROM session_message WHERE session_id=? AND type IN ('assistant','user','compaction') ORDER BY seq",
            (sid,),
        ):
            body = json.loads(data)
            indices[key] = len(rows)
            if kind == "user":
                rows.append(("userMessage", public_text(body.get("text")), None))
            elif kind == "assistant":
                rows.append(
                    (
                        "agentMessage",
                        public_text(parts.get(key, []) + (body.get("content") or [])),
                        None,
                    )
                )
            elif (
                body.get("status") == "completed"
                and not body.get("native")
                and not body.get("providerContext")
            ):
                meta = body.get("metadata") or {}
                start = indices.get(meta.get("keepID"))
                cp = dict(kind="opencode")
                if start is not None and start < len(rows):
                    # Resolve the whole span in the richer ACP journal,
                    # including tools and images, using the native message ID.
                    cp.update(
                        complete=True,
                        startMessage=history_key(meta["keepID"]),
                        keep=[
                            history_key(t)
                            for k, t, _ in rows[start:]
                            if k != "contextCompaction" and t
                        ],
                        position=0,
                    )
                rows.append(("contextCompaction", body.get("summary"), cp))
        return rows
    finally:
        db.close()


def acp_native_history(kind, session, cwd, exe):
    cwd = Path(cwd).resolve()
    home = Path.home()
    try:
        rows = []
        if kind == "opencode":
            if not re.fullmatch(r"ses_[A-Za-z0-9_-]{8,100}", session):
                return []
            file = history_path(
                Path(os.getenv("XDG_DATA_HOME", home / ".local/share")),
                "opencode",
                "opencode.db",
            )
            if file:
                rows = oc_transcript(file, session, cwd)
        else:
            sid = str(uuid.UUID(session))
            if sid != session:
                return []
            if kind in ("qoder", "claude"):
                root = Path(
                    os.getenv("QODERCN_CONFIG_DIR", home / ".qoder-cn")
                    if kind == "qoder"
                    else os.getenv("CLAUDE_CONFIG_DIR", home / ".claude")
                )
                file = history_path(
                    root,
                    "projects",
                    re.sub("[^a-zA-Z0-9]", "-", str(cwd)),
                    sid + ".jsonl",
                )
                if file:
                    if kind == "qoder":
                        try:
                            rows = qoder_views(exe, cwd, sid)
                        except (OSError, ValueError, subprocess.SubprocessError):
                            pass
                    if not rows:
                        rows = message_chain(file, sid, cwd, kind)
            elif kind == "antigravity":
                file = history_path(
                    home / ".gemini",
                    "antigravity-cli",
                    "brain",
                    sid,
                    ".system_generated",
                    "logs",
                    "transcript.jsonl",
                )
                if file:
                    rows = ag_transcript(file, sid)
        return list(public_history(rows, session))
    except (TypeError, ValueError, AttributeError, OSError, KeyError, sqlite3.Error):
        return []

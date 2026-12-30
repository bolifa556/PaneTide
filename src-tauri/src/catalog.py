"""Client-supplied routines for a shared, read-through Codex capability cache.
No transcript, selected model, credential, or device grant goes into this file.
"""

import contextlib
import fcntl
import hashlib
import json
import os
import re
import stat
import tempfile
from pathlib import Path


def _digest(*values):
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()


def _file_revision(path):
    try:
        info = path.stat()
        return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]
    except OSError:
        return None


def _catalog_header(path):
    # The official file can contain hundreds of KiB of internal instructions.
    # With an ETag we only need its small envelope, never its model details.
    try:
        if not path.is_file() or path.stat().st_size > 16 * 1024 * 1024:
            return None
        with path.open("rb") as stream:
            prefix = stream.read(4096)
            field = re.search(rb'"models"\s*:\s*\[', prefix)
            if field:
                with contextlib.suppress(ValueError):
                    meta = json.loads(prefix[: field.end()] + b"]}")
                    if meta.get("etag") and meta.get("identity"):
                        return meta
            data = json.loads(prefix + stream.read(16 * 1024 * 1024))
        if data.get("identity") and isinstance(data.get("models"), list):
            if not data.get("etag"):
                data["etag"] = _digest(data["models"])
            return data
    except (OSError, ValueError, AttributeError):
        pass
    return None


def _provider_options(home):
    config = home / "config.toml"
    if not config.is_file():
        return {}
    if config.stat().st_size > 1024 * 1024:
        raise ValueError("config too large")
    text = config.read_text()
    try:
        import tomllib

        parsed = tomllib.loads(text)
    except ImportError:
        # Older macOS Python: use only unambiguous string literals in the root.
        header = re.split(r"(?m)^\s*\[", text, maxsplit=1)[0]
        if re.search(r"(?m)^\s*profile\s*=", header):
            raise ValueError("profile requires TOML support")
        parsed = {}
        for k, v in re.findall(
            r"(?m)^\s*(model_catalog_json|model_provider)\s*=\s*(.+)$", header
        ):
            v = v.strip()
            parsed[k] = (
                v[1:-1] if v.startswith("'") and v.endswith("'") else json.loads(v)
            )
    profile = parsed.get("profiles", {}).get(parsed.get("profile"), {})
    return {
        key: profile.get(key, parsed.get(key))
        for key in (
            "model_provider",
            "model_providers",
            "model_catalog_json",
            "forced_chatgpt_workspace_id",
            "openai_base_url",
            "profile",
        )
    }


def _provider_revision(home):
    config = home / "config.toml"
    try:
        if not config.is_file():
            return None
        selected = _provider_options(home)
        if selected.get("model_catalog_json"):
            source = Path(selected["model_catalog_json"]).expanduser()
            selected["source"] = _file_revision(
                source if source.is_absolute() else home / source
            )
        return _digest(selected)
    except (OSError, ValueError, TypeError, AttributeError):
        return _file_revision(config)


def _catalog_state(executable):
    root = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")).resolve()
    binary = Path(executable).resolve()
    path = root / "models_cache.json"
    header = _catalog_header(path)
    partition = _digest("panetide-models-v1", str(root), str(binary))
    scope = _digest(
        partition,
        (header or {}).get("identity"),
        _provider_revision(root),
        _file_revision(root / "auth.json"),
        os.environ.get("OPENAI_BASE_URL"),
    )
    source = (
        [header.get("client_version"), header["etag"]]
        if header
        else _file_revision(path)
    )
    stamp = {"scope": scope, "revision": _digest(scope, source, _file_revision(binary))}
    # An unscoped installation is safe to reuse only inside the open workspace.
    file = (
        Path.home() / ".panetide" / "cache" / ("models-" + partition + ".json")
        if header
        else None
    )
    return stamp, file


def _valid_menu(rows):
    def label(s):
        return isinstance(s, str) and 0 < len(s) < 512

    return (
        isinstance(rows, list)
        and 0 < len(rows) <= 500
        and all(
            isinstance(m, dict)
            and not (
                m.keys()
                - {
                    "id",
                    "name",
                    "description",
                    "efforts",
                    "defaultEffort",
                    "speeds",
                    "images",
                }
            )
            and label(m.get("id"))
            and label(m.get("name"))
            and isinstance(m.get("description", ""), str)
            and isinstance(m.get("efforts"), list)
            and all(label(v) for v in m["efforts"])
            and isinstance(m.get("defaultEffort", ""), str)
            and isinstance(m.get("speeds"), list)
            and all(
                isinstance(v, dict)
                and v.keys() == {"id", "name"}
                and label(v["id"])
                and label(v["name"])
                for v in m["speeds"]
            )
            and isinstance(m.get("images", True), bool)
            for m in rows
        )
    )


def _read_menu(path, stamp):
    if path is None:
        return None
    try:
        info = path.lstat()
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
            or info.st_size > 1024 * 1024
            or path.parent.is_symlink()
            or path.parent.parent.is_symlink()
        ):
            return None
        data = json.loads(path.read_bytes())
        if data.get("revision") == stamp["revision"] and _valid_menu(
            data.get("models")
        ):
            return data["models"]
    except (OSError, ValueError, AttributeError):
        pass
    return None


def public_provider(exe):
    if not exe:
        return False
    path = Path(exe)
    return (
        path.is_symlink()
        and path.resolve().name == "gateway.py"
        and (path.parent / "provider.json").is_file()
    )


def public_index(exe, request):
    import subprocess

    try:
        proc = subprocess.run(
            [exe, "panetide-index"],
            input=json.dumps(request).encode(),
            capture_output=True,
            check=True,
            timeout=9,
        )
        if len(proc.stdout) > 4194304:
            raise ValueError()
        value = json.loads(proc.stdout)
        if isinstance(value, dict) and not value.get("error"):
            return value
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    raise RuntimeError("公共 Agent 的索引暂不可用，请检查连接")


def catalog_snapshot(executable, known=None):
    if public_provider(executable):
        try:
            return public_index(executable, dict(mode="catalog", revision=known)).get(
                "catalog"
            )
        except RuntimeError:
            return None
    stamp, path = _catalog_state(executable)
    if known == stamp["revision"]:
        return None
    rows = _read_menu(path, stamp)
    return {**stamp, "models": rows} if rows else stamp


def _lock_menu(path):
    for directory in (path.parent.parent, path.parent):
        directory.mkdir(exist_ok=True, mode=0o700)
        if directory.is_symlink() or directory.stat().st_uid != os.getuid():
            raise OSError("invalid cache directory")
    fd = os.open(
        path.with_suffix(".lock"), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600
    )
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        return os.fdopen(fd, "r+b")
    except BaseException:
        os.close(fd)
        raise


def shared_catalog(executable, fetch):
    """Only one client asks the existing daemon, even on simultaneous logins."""
    stamp, path = _catalog_state(executable)
    with contextlib.ExitStack() as stack:
        if path:
            try:
                stack.enter_context(_lock_menu(path))
            except OSError:
                path = None
        result = catalog_snapshot(executable)
        if result.get("models"):
            return result
        rows = fetch().get("models")
        if not _valid_menu(rows):
            return {}
        latest, current = _catalog_state(executable)
        if result["revision"] != latest["revision"]:
            # Identity or catalog changed mid-request. Never relabel an old list.
            return {}
        result = {**latest, "models": rows}
        if path and path == current and stamp["revision"] == latest["revision"]:
            try:
                with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
                    stack.callback(Path(tmp.name).unlink, missing_ok=True)
                    tmp.write(json.dumps(result).encode())
                os.replace(tmp.name, path)
            except OSError:
                pass  # read-only storage must not disable model selection
        return result


def draft_models(executable):
    """Read only public menu metadata, without starting an agent or creating a thread."""
    try:
        if public_provider(executable):
            catalog = catalog_snapshot(executable) or {}
            return catalog.get("models") or []
        current = catalog_snapshot(executable).get("models")
        if current:
            return current
        home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
        options = _provider_options(home)
        custom = options.get("model_catalog_json")
        if not custom and options.get("model_provider") not in (None, "openai"):
            return []
        source = home / (Path(custom).expanduser() if custom else "models_cache.json")
        if (
            not source.is_file()
            or source.is_symlink()
            or source.stat().st_uid != os.getuid()
            or source.stat().st_size > 16 * 1024 * 1024
        ):
            return []
        with source.open("rb") as f:
            data = json.loads(f.read(16 * 1024 * 1024))
        rows = []
        for m in data.get("models", []):
            if m.get("visibility") != "list" or not m.get("slug"):
                continue
            rows.append(
                {
                    "id": m["slug"],
                    "name": m.get("display_name") or m["slug"],
                    "description": "",
                    "efforts": [
                        v["effort"] for v in m.get("supported_reasoning_levels") or []
                    ],
                    "defaultEffort": m.get("default_reasoning_level") or "",
                    "speeds": [
                        {"id": v["id"], "name": v["name"]}
                        for v in m.get("service_tiers") or []
                    ],
                    "images": "image" in (m.get("input_modalities") or ["image"]),
                }
            )
        return rows if _valid_menu(rows) else []
    except (TypeError, KeyError, AttributeError, ValueError, OSError):
        return []

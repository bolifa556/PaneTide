"""Only read explicitly published programs. No lookup in other users' homes."""

import json
import os
from pathlib import Path


def publications(registry, manifest=Path("/etc/panetide/environments.json")):
    result = []
    try:
        meta = manifest.lstat()
        if (
            manifest.is_symlink()
            or meta.st_uid
            or meta.st_mode & 0o022
            or meta.st_size > 65536
            or not manifest.is_file()
        ):
            return []
        settings = json.loads(manifest.read_bytes())
        if settings["version"] != 1:
            return []
        for env in settings["environments"][:32]:
            if not env.get("discover", True):
                continue
            # Do not offer a managed entry point to an unauthorized client.
            if env.get("socket"):
                endpoint = Path(env["socket"])
                if (
                    not endpoint.is_absolute()
                    or not endpoint.is_socket()
                    or not os.access(endpoint, os.W_OK)
                ):
                    continue
            for kind, path in env.get("programs", {}).items():
                if kind not in registry or not isinstance(path, str):
                    continue
                p = Path(path)
                if (
                    not p.is_absolute()
                    or ".." in p.parts
                    or not p.is_file()
                    or not os.access(p, os.X_OK)
                ):
                    continue
                result.append(
                    {
                        "kind": kind,
                        "path": path,
                        "environment": str(env.get("label", ""))[:60],
                        "managed": bool(env.get("managed", False)),
                    }
                )
    except (ValueError, OSError, TypeError, AttributeError, KeyError):
        return []
    return result

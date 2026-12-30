"""Probe only metadata for the registered program and its resolved workspace."""

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING or __name__ != "__main__":
    from catalog import _valid_menu, draft_models


def preview(exe, cwd, source):
    sibling = Path(exe).parent / ".panetide-node"
    node = str(sibling) if sibling.is_file() else "node"
    env = {
        k: v for k, v in os.environ.items() if not k.startswith(("NODE_", "PANETIDE_"))
    }
    env.pop("CODEX_THREAD_ID", None)
    cached = draft_models(exe)
    try:
        data = subprocess.run(
            [node, "--input-type=commonjs", "-", exe, cwd, "0" if cached else "1"],
            env=env,
            input=source,
            cwd=Path.home(),
            capture_output=True,
            check=True,
            timeout=23,
        )
        if len(data.stdout) > 2**21:
            raise ValueError()
        result = json.loads(data.stdout)
        if not _valid_menu(result.get("models")):
            result["models"] = cached
        return result
    except (OSError, ValueError, AttributeError, subprocess.SubprocessError):
        return {"models": cached}


if __name__ == "__main__":
    print(
        json.dumps(
            preview(sys.argv[1], sys.argv[2], sys.stdin.buffer.read()),
            ensure_ascii=False,
        )
    )

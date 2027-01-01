"""Stage one reviewed publication, without installing or changing users.

Run as an unprivileged account, with spec, agent-registry.json and a new
staging directory. --scan checks only the declared program directories.
--bundle stages host and worker assets using the repository's pinned tools.
No login files, shell profiles or private runtime directories are copied.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path


def field(value):
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,70}", value):
        raise ValueError("invalid service name")
    return value


def absolute(value):
    if (
        not re.fullmatch(r"/[A-Za-z0-9_./-]+", value)
        or ".." in Path(value).parts
        or str(Path(value)) != value
        or value.startswith("//")
    ):
        raise ValueError("invalid installation path")
    return value


def discover(env, registry):
    """Only discover executable filenames, never run a discovered program."""
    roots = [absolute(root) for root in env["searchPaths"]]
    names = {
        k: [field(k), *(field(a) for a in v.get("aliases", []))]
        for k, v in registry.items()
        if v["protocol"] in ("acp", "codex")
    }
    check = """import os,sys,json
from pathlib import Path
roots, names = json.load(sys.stdin)
found={}
for kind,aliases in names.items():
    for root in roots:
        for name in aliases:
            p=Path(root)/name
            if p.is_file() and os.access(p,os.X_OK):
                found.setdefault(kind,str(p))
print(json.dumps(found))
"""
    args = [sys.executable]
    if env["type"] == "docker":
        args = [
            "docker",
            "exec",
            "-i",
            "--user=" + field(env["owner"]),
            field(env["container"]),
            "/usr/bin/python3",
        ]
    return json.loads(
        subprocess.check_output(
            [*args, "-I", "-c", check],
            input=json.dumps([roots, names]).encode(),
            timeout=10,
        )
    )


def bundle(stage, env, programs):
    sources = Path(__file__).resolve().parent
    repo = sources.parents[1]
    tools = repo / "src-tauri/src"
    target = stage / "host"
    worker = stage / "worker"
    for p in (target, worker):
        p.mkdir(mode=0o700)
        shutil.copyfile(stage / "provider.json", p / "provider.json")
        shutil.copyfile(sources / "gateway.py", p / "gateway.py")
        (p / "gateway.py").chmod(0o755)
    for name in programs:
        if name != "arguments":
            (target / name).symlink_to("gateway.py")
    if "codex" in programs:
        if env.get("node"):
            (target / ".panetide-node").symlink_to(absolute(env["node"]))
        subprocess.run(
            [
                repo / "node_modules/.bin/esbuild",
                sources / "rpc.cjs",
                "--bundle",
                "--platform=node",
                "--minify",
                "--outfile=" + str(target / "rpc.cjs"),
            ],
            check=True,
            timeout=30,
        )
        (worker / "index.py").write_bytes(
            (tools / "catalog.py").read_bytes()
            + b"\n"
            + (tools / "server_scope.py").read_bytes()
        )
    if "claude" in programs:
        subprocess.run(
            ["node", repo / "scripts/pack-claude.mjs", worker / "claude.mjs"],
            check=True,
            timeout=35,
        )
    shutil.copyfile(tools / "panetide_cli.py", worker / "pt")
    (worker / "quota.py").write_bytes(
        (tools / "quota_cache.py").read_bytes()
        + b"\n"
        + (tools / "quota.py").read_bytes()
    )


def render(config, registry, root, scan=False, include_assets=False):
    environments = []
    used = set()
    for env in config["environments"]:
        name = field(env["id"])
        if name in used or env["type"] not in ("docker", "native"):
            raise ValueError("invalid environment or duplicate ID")
        used.add(name)
        suffix = "panetide-" + name
        path = Path(absolute(env["directory"]))
        native_service = env["type"] == "native" and env.get("managed") is True
        managed = env["type"] == "docker" or native_service
        programs = {}
        registered = {}
        found = discover(env, registry) if scan and env.get("searchPaths") else {}
        for kind, target in {**found, **env.get("programs", {})}.items():
            if kind not in registry or registry[kind]["protocol"] not in (
                "codex",
                "acp",
            ):
                raise ValueError("unknown Agent")
            programs[field(kind)] = absolute(target)
            registered[kind] = str(path / kind) if managed else programs[kind]
        if not programs:
            raise ValueError("no programs found for " + name)
        environments.append(
            {
                "id": name,
                "programs": registered,
                "managed": managed,
                "label": env["label"],
                "discover": env.get("discover", True),
            }
        )
        if not managed:
            continue
        group = field(env["group"])
        user = field(env["owner"])
        if user == "root" or (user.isdigit() and not int(user)):
            raise ValueError("public programs require an unprivileged user")
        home = absolute(env["home"])
        mount = absolute(env["worker"])
        if native_service:
            if any(registry[k]["protocol"] != "acp" for k in programs):
                raise ValueError("managed native providers require ACP")
            if mount != str(path) or any(
                str(path / k) == v for k, v in programs.items()
            ):
                raise ValueError("use a separate shared launcher directory")
            bindings = []
            for profile in env["profiles"]:
                if not re.fullmatch(r"\.[A-Za-z0-9_-][A-Za-z0-9_.-]*", profile):
                    raise ValueError("invalid account directory")
                bindings.append(
                    f"BindPaths={home}/{profile}:/var/lib/{suffix}/{profile}"
                )
            if not bindings:
                raise ValueError("missing account directory")
            service = f"""[Service]
User={user}
StateDirectory={suffix}
StateDirectoryMode=0700
Environment=HOME=/var/lib/{suffix}
WorkingDirectory=/var/lib/{suffix}
ProtectHome=tmpfs
{chr(10).join(bindings)}
ProtectProc=invisible
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
ExecStart=/usr/bin/python3 -I {mount}/gateway.py provide"""
        else:
            container = field(env["container"])
            service = f"""After=docker.service

[Service]
ExecStart=/usr/bin/docker exec -i --user={user} --workdir={home} {container} /usr/bin/python3 -I {mount}/gateway.py provide
ProtectHome=yes
RestrictAddressFamilies=AF_UNIX"""
        programs["arguments"] = {
            k: v["args"] for k, v in registry.items() if k in programs and v.get("args")
        }
        socket = "/run/" + suffix + ".sock"
        environments[-1]["socket"] = socket
        provider = root / name
        provider.mkdir()
        (provider / "provider.json").write_text(
            json.dumps(
                {
                    "programs": programs,
                    "sessionRoutes": {
                        k: registry[k]["sessionEnv"]
                        for k in programs
                        if k in ("antigravity", "dsh") and registry[k].get("sessionEnv")
                    },
                    "socket": socket,
                    **(
                        {"executor": absolute(env["executor"])}
                        if "codex" in programs
                        else {}
                    ),
                }
            )
        )
        if include_assets:
            bundle(provider, env, programs)
        (root / (suffix + ".socket")).write_text(f"""[Unit]
Description=PaneTide {name} protocol socket

[Socket]
ListenStream={socket}
SocketGroup={group}
SocketMode=0660
Accept=yes
MaxConnections=64
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
""")
        (root / (suffix + "@.service")).write_text(f"""[Unit]
Description=PaneTide {name} stream
{service}
StandardInput=socket
StandardOutput=socket
StandardError=null
NoNewPrivileges=yes
ProtectSystem=strict
PrivateTmp=yes
UMask=0077
""")
    (root / "environments.json").write_text(
        json.dumps(
            {"version": 1, "environments": environments}, ensure_ascii=False, indent=2
        )
        + "\n"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("spec", type=Path)
    parser.add_argument("registry", type=Path)
    parser.add_argument("stage", type=Path)
    parser.add_argument(
        "--scan", action="store_true", help="Find supported programs in searchPaths"
    )
    parser.add_argument(
        "--bundle", action="store_true", help="Build the fixed host and worker files"
    )
    args = parser.parse_args()
    if os.geteuid() == 0:
        parser.error("请先以普通用户生成配置")
    args.stage.mkdir(mode=0o700)
    render(
        json.loads(args.spec.read_text()),
        json.loads(args.registry.read_text()),
        args.stage,
        args.scan,
        args.bundle,
    )

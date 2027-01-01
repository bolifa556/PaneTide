"""Read official quota windows on demand. Never infer plan limits from token usage."""

import datetime
import hashlib
import json
import math
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

if "quota_file" not in globals():  # Standalone fixture, also embedded by the client.
    import runpy

    helpers = runpy.run_path(str(Path(__file__).with_name("quota_cache.py")))
    quota_file = helpers["quota_file"]
    cached_quota = helpers["cached_quota"]
    display_quota = helpers["display_quota"]

os.umask(0o077)
exe = sys.argv[1]
kind = sys.argv[3] if len(sys.argv) > 3 else "codex"
if kind not in ("codex", "antigravity", "qoder", "claude"):
    sys.exit(1)
directory = (
    Path(sys.argv[2])
    if len(sys.argv) > 2 and sys.argv[2]
    else Path.home() / ".panetide" / "cache"
)
# A published provider still owns the shared lock and the vendor query.
# Keep its last display fields in the SSH cache for nonblocking login reads.
published = (
    Path(exe).parent.joinpath("provider.json").is_file()
    and Path(exe).is_symlink()
    and Path(exe).resolve().name == "gateway.py"
)
if published and kind == "claude":
    os.execv(exe, [exe, "panetide-quota"])
for folder in (directory.parent, directory):
    folder.mkdir(mode=0o700, exist_ok=True)
    if (
        folder.is_symlink()
        or (
            os.name != "nt"
            and (folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o022)
        )
        or (os.name == "nt" and folder.is_junction())
    ):
        sys.exit(1)
cache = quota_file(directory, exe, kind)
# Lock only this instance. After atomic replacement waiters re-read the new path.
if os.name == "nt":
    import atexit

    from pt_windows import check_private, locked

    guard = locked(cache)
    guard.__enter__()
    atexit.register(guard.__exit__, None, None, None)
    check_private(cache)
    if not cache.exists():
        cache.touch()
else:
    import fcntl

    lock = os.open(
        cache, os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600
    )
    signal.alarm(52)
    fcntl.flock(lock, fcntl.LOCK_EX)
    signal.alarm(0)
if cache.is_symlink() or not cache.is_file():
    sys.exit(1)
previous = cached_quota(cache)
if previous and previous.get("ageMs", 0) < 300000:
    print(json.dumps(previous))
    sys.exit()


def timeout(*args):
    raise TimeoutError()


if os.name != "nt":
    signal.signal(signal.SIGALRM, timeout)
result = {}
meters = []


def meter(minutes, remaining, reset, label):
    if minutes not in (300, 10080) and not (
        isinstance(minutes, int) and 40320 <= minutes <= 44640
    ):
        return
    if (
        type(remaining) not in (int, float)
        or not math.isfinite(remaining)
        or not 0 <= remaining <= 100
    ):
        return
    if not isinstance(label, str) or len(label) > 72 or not label.isprintable():
        label = ""
    if isinstance(reset, str):
        try:
            reset = int(
                datetime.datetime.fromisoformat(
                    reset.replace("Z", "+00:00")
                ).timestamp()
            )
        except (ValueError, OverflowError, OSError):
            reset = None
    m = {
        "period": "5h" if minutes == 300 else "week" if minutes == 10080 else "month",
        "remaining": round(remaining),
    }
    if label:
        m["group"] = label
    if type(reset) in (int, float) and 0 < reset < 4102444800:
        m["resetsAt"] = int(reset)
    if m not in meters and len(meters) < 32:
        meters.append(m)
    if minutes == 10080:
        result.setdefault("remaining", round(remaining))


def identity(name, email):
    for field, value in (("name", name), ("email", email)):
        if (
            isinstance(value, str)
            and value.strip()
            and value.isprintable()
            and len(value) <= 254
        ):
            result[field] = value.strip()


def qoder_usage():
    # Account-only SDK control channel. No prompt, model, project, transcript
    # or credential leaves the process. The CLI reads its own local identity.
    import threading

    with subprocess.Popen(
        [exe, "--sdk"],
        cwd=Path.home(),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=dict(
            os.environ,
            QODER_AGENT_SDK_DAEMON="1",
            QODER_AGENT_SDK_ENTRYPOINT="sdk-ts",
            QODER_AGENT_SDK_VERSION="1.0.63",
        ),
    ) as child:
        timer = threading.Timer(18, child.kill)
        timer.start()

        def request(number, op, **params):
            rid = "pt_" + str(number)
            msg = dict(
                type="control_request",
                request_id=rid,
                request=dict(type="daemon." + op, **params),
            )
            child.stdin.write(json.dumps(msg).encode() + b"\n")
            child.stdin.flush()
            for _ in range(32):
                line = child.stdout.readline(262144)
                if not line or len(line) >= 262144:
                    break
                frame = json.loads(line)
                if frame.get("type") != "control_response":
                    continue
                response = frame.get("response") or {}
                if response.get("request_id") == rid:
                    if response.get("subtype") != "success":
                        break
                    return response.get("response") or {}
            raise ValueError("Qoder CN usage unavailable")

        try:
            hello = request(
                1,
                "initialize",
                daemon_protocol_version=2,
                sdk_version="1.0.63",
                capabilities=["multi_session_v2"],
                auth={"type": "qodercli"},
            )
            if "daemon_queries_v1" not in hello.get("capabilities", []):
                return {}
            return request(2, "get_usage_info").get("usage") or {}
        finally:
            try:
                child.stdin.close()
                child.wait(timeout=1)
            except (OSError, subprocess.TimeoutExpired):
                child.kill()
                child.wait()
            finally:
                timer.cancel()


def qoder_meters(data):
    def valid(v):
        return type(v) in (int, float) and 0 <= v <= 1e12

    if not isinstance(data, dict) or data.get("usageType", "credits") != "credits":
        return
    for key, old, label in (
        ("userQuota", "user_quota", "个人套餐"),
        ("addOnQuota", "add_on_quota", "附加额度"),
        ("orgResourcePackage", "org_resource_package", "组织资源包"),
    ):
        row = data.get(key) or data.get(old)
        if not isinstance(row, dict) or row.get("unit", "credits") != "credits":
            continue
        total = row.get("total", row.get("cap"))
        used, left = row.get("used"), row.get("remaining")
        if not valid(total) or not total:
            continue
        if left is None and valid(used):
            left = total - used
        if valid(left) and left <= total:
            meters.append(
                dict(
                    period="plan",
                    remaining=round(100 * left / total),
                    credits=left,
                    total=total,
                    group=label,
                )
            )


def cli_account():
    # Status can be account-only. Never turn cash, token counts or the
    # aggregate remaining across several packages into a plan percentage.
    flags = ["status", "--output", "json"] if kind == "qoder" else ["auth", "status"]
    status = subprocess.run(
        [exe, *flags],
        check=False,
        cwd=Path.home(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=12,
    )
    if status.returncode or len(status.stdout) > 262144:
        return
    data = json.loads(status.stdout)
    if data.get("logged_in" if kind == "qoder" else "loggedIn") is True:
        identity(data.get("username") or data.get("name"), data.get("email"))
        if kind == "qoder":
            plan = data.get("plan")
            if isinstance(plan, str) and plan.isprintable() and len(plan) <= 64:
                result["plan"] = plan
            qoder_meters(data.get("credits"))
            if not meters:
                qoder_meters(qoder_usage())


def antigravity():
    p = subprocess.Popen(
        [exe, "usage", "--json"],
        cwd=Path.home(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    try:
        out, _ = p.communicate(timeout=42)
    except subprocess.TimeoutExpired:
        if os.name == "nt":
            from pt_windows import stop

            stop(p)
        else:
            os.killpg(p.pid, signal.SIGKILL)
        p.wait()
        return
    if p.returncode or len(out) > 262144:
        return
    data = json.loads(out)
    payload = data.get("command", {}).get("data", data)
    actor = payload.get("account")
    if isinstance(actor, dict):
        identity(actor.get("name"), actor.get("email"))
    groups = payload.get("groups", [])
    for group in groups:
        for bucket in group.get("buckets", []):
            period = {"weekly": 10080, "5h": 300, "monthly": 43200}.get(
                bucket.get("window")
            )
            amount = bucket.get("remaining_fraction")
            if type(amount) in (float, int):
                meter(
                    period,
                    100 * amount,
                    bucket.get("reset_time"),
                    group.get("name", ""),
                )

    # Some releases publish the account only in the login-status command.
    # Parse that one documented line, never forward CLI diagnostics or tokens.
    if not result.get("email"):
        status = subprocess.run(
            [exe, "login", "--status"],
            cwd=Path.home(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=4,
            check=False,
        )
        if status.returncode == 0 and len(status.stdout) <= 2048:
            match = re.match(
                rb"^Signed in as ([a-zA-Z0-9.!#$%&*+_=-]{1,128}@[a-zA-Z0-9.-]+\.[a-zA-Z]+)(?:\s|$)",
                status.stdout.strip(),
                re.IGNORECASE,
            )
            if match:
                identity(None, match[1].decode("ascii"))


def rpc(id, method, params=None):
    message = {"method": method}
    if id is not None:
        message["id"] = id
    if params is not None:
        message["params"] = params
    p.stdin.write(json.dumps(message).encode() + b"\n")
    p.stdin.flush()
    if id is None:
        return
    for _ in range(64):
        line = p.stdout.readline(262144)
        if not line:
            break
        item = json.loads(line)
        if item.get("id") == id:
            return item.get("result") or {}
    return {}


def codex():
    global p
    p = subprocess.Popen(
        [exe, "app-server"],
        env={"TOKIO_WORKER_THREADS": "2", **os.environ},
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        cwd=Path.home(),
    )
    try:
        if os.name == "nt":
            import threading

            alarm = threading.Timer(17, lambda: p.kill() if p.poll() is None else None)
            alarm.daemon = True
            alarm.start()
        else:
            signal.alarm(17)
        rpc(1, "initialize", {"clientInfo": {"name": "panetide", "version": "1"}})
        rpc(None, "initialized")
        account = rpc(2, "account/read", {"refreshToken": False}).get("account") or {}
        identity(account.get("name"), account.get("email"))
        if account.get("type") == "chatgpt":
            limits = rpc(3, "account/rateLimits/read")
            pools = limits.get("rateLimitsByLimitId") or {}
            if not pools:
                pools = {"codex": limits.get("rateLimits") or {}}
            for key, group in sorted(pools.items(), key=lambda row: row[0] != "codex"):
                if not isinstance(group, dict):
                    continue
                label = group.get("limitName") or ("" if key == "codex" else key)
                for k in ("primary", "secondary"):
                    window = group.get(k) or {}
                    percent = window.get("usedPercent")
                    if type(percent) in (int, float):
                        meter(
                            window.get("windowDurationMins"),
                            100 - percent,
                            window.get("resetsAt"),
                            label,
                        )
            account_id = account.get("accountId") or account.get("chatgptAccountId")
            if account_id and isinstance(account_id, str):
                result["poolId"] = hashlib.sha256(
                    json.dumps(
                        [kind, account_id, account.get("workspaceId"), sorted(pools)]
                    ).encode()
                ).hexdigest()
            plan = account.get("planType")
            if isinstance(plan, str) and plan.isprintable() and len(plan) < 48:
                result["plan"] = plan
    finally:
        if os.name == "nt":
            alarm.cancel()
        else:
            signal.alarm(0)
        try:
            p.stdin.close()
        except BrokenPipeError:
            pass
        try:
            p.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


try:
    if published:
        reply = subprocess.run(
            [exe, "panetide-quota"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            check=False,
            timeout=50,
        )
        if reply.returncode or len(reply.stdout) >= 32768:
            sys.exit(1)
        raw = json.loads(reply.stdout)
        elapsed = raw.get("ageMs", 0)
        if type(elapsed) is not int or elapsed < 0:
            sys.exit(1)
        result = display_quota(raw, elapsed / 1000, time.time())
    else:
        {"codex": codex, "antigravity": antigravity}.get(kind, cli_account)()
except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
    pass
if meters:
    result["meters"] = meters
if not result:
    sys.exit(1)
# A partial response is useful for settings, but cannot replace valid windows
# or extend their lifetime. A different signed-in identity replaces the record.
if (
    previous.get("meters")
    and not result.get("meters")
    and (result.get("email") or result.get("poolId"))
    and all(result.get(k) == previous.get(k) for k in ("email", "poolId", "plan"))
):
    print(json.dumps(result))
    sys.exit()
tmp = tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False)
try:
    with tmp:
        json.dump({k: v for k, v in result.items() if k != "ageMs"}, tmp)
    if result.get("ageMs"):
        sampled = time.time() - result["ageMs"] / 1000
        os.utime(tmp.name, (sampled, sampled))
    os.replace(tmp.name, cache)
finally:
    Path(tmp.name).unlink(missing_ok=True)
print(json.dumps(result))

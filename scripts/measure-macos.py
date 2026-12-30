"""Run the opt-in QA workload and group new PaneTide/WebKit processes on this Mac.
Use when other WebKit apps and SSH connections are idle. Stop if the attribution is ambiguous.
"""

import os
import subprocess
import sys
import time

offline = os.environ.get("PANETIDE_OFFLINE_QA") == "1"
if len(sys.argv) != 2 or not os.environ.get("PANETIDE_TEST_SHOTS"):
    sys.exit("Set PANETIDE_TEST_SHOTS and pass a QA binary.")
if not offline and not os.environ.get("PANETIDE_TEST_HOST"):
    sys.exit("Choose PANETIDE_OFFLINE_QA=1 or a trusted PANETIDE_TEST_HOST.")
if offline and os.environ.get("PANETIDE_TEST_HOST"):
    sys.exit("Unset PANETIDE_TEST_HOST for the isolated offline QA.")

checkpoints = (
    tuple(
        "Offline QA shot:desktop-" + name
        for name in ("device", "images", "preview", "repeated", "pty")
    )
    if offline
    else ("QA measure-",)
)


def candidates():
    return {
        int(line.split()[0]): line.split()[-1].split("/")[-1]
        for line in subprocess.check_output(
            ["ps", "-Ao", "pid=,comm="], text=True
        ).splitlines()
        if "com.apple.WebKit." in line or (not offline and line.endswith("/ssh"))
    }


before = candidates()
with subprocess.Popen(
    [sys.argv[1]],
    env={**os.environ, "PANETIDE_TEST_PERF": "yes"},
    text=True,
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
) as process:
    start = time.monotonic()
    for line in process.stdout:
        print(round(time.monotonic() - start, 2), line.rstrip(), flush=True)
        if not line.startswith(checkpoints):
            continue
        current = candidates()
        ids = [pid for pid in current if pid not in before]
        web = [current[pid] for pid in ids if "WebKit." in current[pid]]
        if sorted(web) != [
            "com.apple.WebKit." + suffix
            for suffix in ("GPU", "Networking", "WebContent")
        ]:
            print("Ambiguous WebKit process count, skipping this sample")
            continue
        try:
            metrics = subprocess.check_output(
                ["footprint", "--noCategories", str(process.pid), *map(str, ids)],
                text=True,
                timeout=10,
            )
            for item in metrics.splitlines():
                if "Footprint:" in item:
                    print(item, flush=True)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            print(error, flush=True)
    sys.exit(process.wait())

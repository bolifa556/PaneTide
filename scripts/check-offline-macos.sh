#!/bin/bash
# Build a separate, disposable and incognito WebKit harness. Never use the
# normal bundle identifier or a user's saved SSH settings.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
: "${PANETIDE_CACHE:=$HOME/Library/Caches/panetide-dev}"
: "${PANETIDE_TEST_SHOTS:=$PANETIDE_CACHE/offline-shots}"
export PANETIDE_TEST_SHOTS PANETIDE_CACHE PANETIDE_OFFLINE_QA="${PANETIDE_OFFLINE_QA:-1}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PANETIDE_CACHE/target}"
export COPYFILE_DISABLE=1
if [[ -x "$PANETIDE_CACHE/cargo/bin/cargo" ]];then
  export CARGO_HOME="$PANETIDE_CACHE/cargo" RUSTUP_HOME="$PANETIDE_CACHE/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
if [[ -x "$PANETIDE_CACHE/node/bin/node" ]];then export PATH="$PANETIDE_CACHE/node/bin:$PATH"; fi
work="$(python3 "$root/scripts/stage.py")"
test -x "$work/node_modules/.bin/vite" || (cd "$work" && npm ci --ignore-scripts --no-audit --no-fund)
scratch="$(mktemp -d "$PANETIDE_CACHE/native-test.XXXXXXXX")"
trap 'rm -rf "$scratch"' EXIT
cp -cR "$work/." "$scratch/"
cd "$scratch"
npm run build
cd src-tauri
python3 - <<'PY'
from pathlib import Path
import json
path=Path("tauri.conf.json")
config=json.loads(path.read_text())
config['identifier']='dev.panetide.qa.offline'
for w in config['app']['windows']:
    # The test window must continue its JS assertions when covered or the screen is locked.
    w.update(incognito=True,focus=False,backgroundThrottling="disabled",title="PaneTide · Offline QA")
path.write_text(json.dumps(config))
PY
cargo build --locked --features ui-tests,custom-protocol
if [[ "$PANETIDE_OFFLINE_QA" == settings || "$PANETIDE_OFFLINE_QA" == studio ]]; then
  mkdir -m 700 "$scratch/home"
  HOME="$scratch/home" CODEX_HOME="$scratch/home/.codex" "$CARGO_TARGET_DIR/debug/panetide"
elif [[ "${PANETIDE_RTC_QA:-}" == 1 ]]; then
  python3 "$root/scripts/rtc-loopback.py" "$CARGO_TARGET_DIR/debug/panetide"
else
  "$CARGO_TARGET_DIR/debug/panetide"
fi

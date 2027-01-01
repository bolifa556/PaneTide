#!/bin/bash
# The optional Internet transport is a separately signed binary. Never link
# iroh, QUIC or the rendezvous client into the desktop app.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
export PANETIDE_CACHE="${PANETIDE_CACHE:-$HOME/Library/Caches/panetide-dev}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PANETIDE_CACHE/target}"
if [[ -x "$PANETIDE_CACHE/cargo/bin/cargo" ]];then
  export CARGO_HOME="$PANETIDE_CACHE/cargo" RUSTUP_HOME="$PANETIDE_CACHE/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
export COPYFILE_DISABLE=1
mkdir -p "$root/output" "$PANETIDE_CACHE"
scratch="$(mktemp -d "$PANETIDE_CACHE/build-network.XXXXXXXX")"
trap 'rm -rf "$scratch"' EXIT
rsync -r --exclude='._*' --exclude='target' "$root/network/" "$scratch/source/"
cd "$scratch/source"
cargo test --locked
. "$root/scripts/release-paths.sh"
(panetide_release_paths; cargo build --release --locked)
binary=panetide-network
panetide_check_paths "$CARGO_TARGET_DIR/release/$binary"
arch="$(lipo -archs "$CARGO_TARGET_DIR/release/$binary")"
asset="PaneTide-Network-1.1.1-macOS-$arch.ptplugin"
install -m 755 "$CARGO_TARGET_DIR/release/$binary" "$scratch/$asset"
python3 - "$root/scripts/sign-macos.py" "$scratch/$asset" <<'PY'
import runpy,sys
signing=runpy.run_path(sys.argv[1])
signing["sign"](sys.argv[2],"dev.panetide.desktop.network",*signing["identity"]())
PY
codesign --verify --strict "$scratch/$asset"
cp "$scratch/$asset" "$root/output/$asset"
python3 "$root/scripts/network-distribution.py" "$root/output/$asset"
if [[ -d "$root/output/PaneTide.app" ]];then
  python3 "$root/tests/network_package.py" "$root/output/PaneTide.app" "$root/output/$asset" --standalone
fi
cd "$root/output"
shasum -a 256 "$asset" > "$asset.sha256"
shasum -a 256 -c "$asset.sha256"
shasum -a 256 -c "${asset%.ptplugin}.source.zip.sha256"
du -h "$asset"

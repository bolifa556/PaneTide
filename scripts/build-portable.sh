#!/usr/bin/env bash
# Build on Ubuntu 24.04 amd64. Inputs are pinned in package-portable.py.
# Signing is a separate action on the release machine.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
target=${1:?Usage: build-portable.sh Windows-x64|Linux-x64 [output] [--network-only]}
work=${2:-"$root/output/prepared-$target"}
tools=${PANETIDE_TOOLS:-"${XDG_CACHE_HOME:-$HOME/.cache}/panetide/tools"}
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$root/target"}
export CARGO_INCREMENTAL=0
mkdir -p "$work" "$tools" "$CARGO_TARGET_DIR"
work="$(realpath "$work")"
tools="$(realpath "$tools")"
export CARGO_TARGET_DIR="$(realpath "$CARGO_TARGET_DIR")"
maps="--remap-path-prefix=$root=/build/panetide --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/build/cargo --remap-path-prefix=$HOME=/build/home"
case "$target" in
  Windows-x64)
    triple=x86_64-pc-windows-gnu
    export CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-gcc
    export CXX_x86_64_pc_windows_gnu=x86_64-w64-mingw32-g++
    export AR_x86_64_pc_windows_gnu=x86_64-w64-mingw32-ar
    # Use the LLVM linker included in the Rust toolchain. This also handles
    # TLS initializers correctly with the Ubuntu 24.04 MinGW import libraries.
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=rust-lld
    lib="$(dirname "$(x86_64-w64-mingw32-gcc -print-libgcc-file-name)")"
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS="-C link-self-contained=yes -L native=/usr/x86_64-w64-mingw32/lib -L native=$lib $maps"
    bins=(--features custom-protocol,channel --bins)
    ;;
  Linux-x64)
    triple=x86_64-unknown-linux-gnu
    export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS="$maps"
    bins=(--features custom-protocol --bin panetide)
    ;;
  *) echo "Unsupported platform" >&2; exit 2 ;;
esac
flags=(--release --locked --target "$triple")
cargo build "${flags[@]}" --manifest-path network/Cargo.toml
if [[ "${3:-}" == --network-only ]]; then exit 0; fi
test ! -e "$work/PaneTide" || { echo "Choose an empty output directory." >&2; exit 1; }
python3 scripts/package-portable.py fetch "$target" "$work" --tools "$tools"
if [[ "$target" == Windows-x64 ]]; then
  refs="$(mktemp -d)"
  trap 'rm -rf "$refs"' EXIT
  unzip -oq "$tools/refs-net48.zip" 'build/.NETFramework/v4.8/*' -d "$refs"
  node scripts/display-theme.mjs > "$refs/Themes.txt"
  mcs -noconfig -nostdlib -langversion:latest -platform:x64 -optimize+ -target:exe \
    -lib:"$refs/build/.NETFramework/v4.8" \
    -r:mscorlib,System,System.Core,System.Web.Extensions,System.Drawing,UIAutomationClient,UIAutomationTypes,WindowsBase \
    -out:"$CARGO_TARGET_DIR/PaneTide.Desktop.exe" src-tauri/desktop/Windows.cs
  mcs -noconfig -nostdlib -langversion:latest -platform:x64 -optimize+ -target:winexe \
    -lib:"$refs/build/.NETFramework/v4.8" \
    -r:mscorlib,System,System.Core,System.Web.Extensions,System.Drawing,System.Windows.Forms \
    -resource:src-tauri/icons/icon.png,Icon.png -resource:src-tauri/desktop/WebView2.json,WebView2.json \
    -resource:"$refs/Themes.txt",Themes.txt \
    -win32icon:src-tauri/icons/icon.ico \
    -out:"$CARGO_TARGET_DIR/PaneTide.Display.exe" src-tauri/desktop/Display*.cs
fi
npm ci --ignore-scripts --no-audit --no-fund
npm run build
cargo build "${flags[@]}" --manifest-path src-tauri/Cargo.toml "${bins[@]}"
(cd network && python3 ../scripts/network-distribution.py "$work/PaneTide-Network.source.zip" "$triple")
python3 scripts/application-notices.py "$work/PaneTide-Network.source.zip" "$tools/$triple-notices.txt" "$triple"
python3 scripts/package-portable.py prepare "$target" "$work" --tools "$tools" --build "$CARGO_TARGET_DIR"

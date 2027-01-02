#!/bin/bash
# The worktree may be on ExFAT. Build and sign on a filesystem with executable bits.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
export PANETIDE_CACHE="${PANETIDE_CACHE:-$HOME/Library/Caches/panetide-dev}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PANETIDE_CACHE/target}"
export COPYFILE_DISABLE=1
if [[ -x "$PANETIDE_CACHE/node/bin/node" ]]; then export PATH="$PANETIDE_CACHE/node/bin:$PATH"; fi
if [[ -x "$PANETIDE_CACHE/cargo/bin/cargo" ]]; then
  export RUSTUP_HOME="$PANETIDE_CACHE/rustup" CARGO_HOME="$PANETIDE_CACHE/cargo"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
. "$root/scripts/release-paths.sh"
mode="${1:---release}"
case "$mode" in
  --prepare|--finish|--release) ;;
  *) echo "Usage: bash scripts/build-macos.sh [--prepare | --finish]" >&2; exit 2 ;;
esac
umask 077
version="$(plutil -extract version raw "$root/package.json")"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
prepared="$PANETIDE_CACHE/prepared/$version"
mkdir -p "$PANETIDE_CACHE"
verify="$(mktemp -d "$PANETIDE_CACHE/package-check.XXXXXXXX")"
trap 'rm -rf "$verify"' EXIT
if [[ "$mode" == --finish ]]; then
  # Use the private APFS copy, not a ZIP supplied by a caller or the public
  # preview folder. Verify the exact artifact, then sign a fresh copy.
  if [[ ! -f "$prepared/preview.zip.sha256" ]]; then
    echo "缺少本机预览包，请先运行 bash scripts/build-macos.sh --prepare。" >&2
    exit 1
  fi
  cp "$prepared/preview.zip" "$verify/preview.zip"
  cp "$prepared/THIRD-PARTY.txt" "$verify/THIRD-PARTY.txt"
  cd "$verify"
  shasum -a 256 -c "$prepared/preview.zip.sha256"
  ditto -x -k preview.zip "$verify/sign"
  app="$verify/sign/PaneTide.app"
  codesign --verify --strict --deep "$app"
else
  work="$(python3 "$root/scripts/stage.py")"
  cd "$work"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
  npm test
  cargo test --locked --manifest-path src-tauri/Cargo.toml
  # The final signer is selected and checked by this script alone.
  (panetide_release_paths; PANETIDE_SIGN_VAULT=1 APPLE_SIGNING_IDENTITY=- npm run package)
  app="$CARGO_TARGET_DIR/release/bundle/macos/PaneTide.app"
fi
panetide_check_paths "$app/Contents/MacOS/panetide"
test "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" = "$version"
test "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = "dev.panetide.desktop"
if LC_ALL=C grep -a -q 'PANETIDE_TEST_HOST' "$app/Contents/MacOS/panetide"; then
  echo "Refusing to package the integration test driver." >&2
  exit 1
fi
out="$root/output"
arch="$(lipo -archs "$app/Contents/MacOS/panetide")"
if [[ "$mode" != --finish ]]; then
  module="$out/PaneTide-Network-1.1.1-macOS-$arch.ptplugin"
  [[ -f "$module" && ! -L "$module" ]] || { echo "请先构建适配 $arch 的网络增强组件。"; exit 1; }
  codesign --verify --strict "$module"
  panetide_check_paths "$module"
  python3 "$root/scripts/application-notices.py" "${PANETIDE_NETWORK_SOURCE:-${module%.ptplugin}.source.zip}" "$verify/THIRD-PARTY.txt"
  panetide_check_paths "$verify/THIRD-PARTY.txt"
  mkdir -p "$app/Contents/Resources"
  gzip -9 -nc "$module" > "$app/Contents/Resources/PaneTide-Network.ptplugin.gz"
  gzip -dc "$app/Contents/Resources/PaneTide-Network.ptplugin.gz" | cmp - "$module"
fi
name="PaneTide-$version"
if [[ "$mode" == --prepare ]]; then
  name="$name-preview"
  out="$out/$name"
  codesign --force --sign - --timestamp=none "$app"
else
  python3 "$root/scripts/sign-macos.py" "$app"
fi
codesign --verify --strict --deep "$app"
mkdir -p "$out"
archive="$name-macOS-$arch.zip"
if [[ "$mode" == --prepare ]]; then
  ditto -c -k --norsrc --noextattr --keepParent "$app" "$verify/$archive"
else
  # Keep the bundle layout readable by the previous signed in-app updater.
  # Release notices ship alongside the ZIP. The installer remains embedded.
  install -m 644 "$verify/THIRD-PARTY.txt" "$out/$name-macOS-NOTICES.txt"
  ditto -c -k --norsrc --noextattr --keepParent "$app" "$verify/$archive"
fi
ditto -x -k "$verify/$archive" "$verify/unpacked"
codesign --verify --strict --deep "$verify/unpacked/PaneTide.app"
cmp "$app/Contents/MacOS/panetide" "$verify/unpacked/PaneTide.app/Contents/MacOS/panetide"
if [[ "$mode" != --prepare ]]; then
  installer="install.command"
  install -m 755 "$root/scripts/install-macos.command" "$verify/unpacked/$installer"
  # Verify the shipped module against the same signer, test its offline
  # startup and exercise an upgrade for two profiles before publishing.
  python3 "$root/tests/network_package.py" "$verify/unpacked/PaneTide.app" \
    "$root/output/PaneTide-Network-1.1.1-macOS-$arch.ptplugin" "$verify/unpacked/$installer"
  if [[ "$mode" == --release ]]; then
    PANETIDE_TEST_APP="$verify/unpacked/PaneTide.app" cargo test --locked \
      --manifest-path "$work/src-tauri/Cargo.toml" signed_network_install -- --ignored
  fi
  # Exercise the installer twice on an isolated home before publishing.
  test -x "$verify/unpacked/$installer"
  HOME="$verify/test-home" "$verify/unpacked/$installer" > "$verify/install.log"
  HOME="$verify/test-home" "$verify/unpacked/$installer" >> "$verify/install.log"
  test ! -e "$verify/test-home/.panetide/desktop/network-v1"
  test "$(grep -c '签名校验通过' "$verify/install.log")" = 2
  cmp "$app/Contents/MacOS/panetide" "$verify/test-home/Applications/PaneTide.app/Contents/MacOS/panetide"
fi
if [[ "$mode" == --prepare ]]; then
  mkdir -p "$prepared"
  cp "$verify/$archive" "$prepared/preview.zip"
  cp "$verify/THIRD-PARTY.txt" "$prepared/THIRD-PARTY.txt"
  (cd "$prepared" && shasum -a 256 preview.zip THIRD-PARTY.txt > preview.zip.sha256)
  echo "预览版使用临时签名，原有 PaneTide.app 保持不变。"
fi
# Only update our own generated bundle. Do not overwrite a user-provided app.
if [[ -L "$out" || -L "$out/PaneTide.app" ]]; then
  echo "请使用实际的输出目录。" >&2
  exit 1
fi
if [[ -e "$out/PaneTide.app" ]]; then
  test "$(plutil -extract CFBundleIdentifier raw "$out/PaneTide.app/Contents/Info.plist")" = "dev.panetide.desktop"
fi
rsync -r --checksum --delete "$app/" "$out/PaneTide.app/"
chmod +x "$out/PaneTide.app/Contents/MacOS/panetide"
codesign --verify --strict --deep "$out/PaneTide.app"
cp "$verify/$archive" "$out/$archive"
cd "$out"
shasum -a 256 "$archive" > "$archive.sha256"
shasum -a 256 -c "$archive.sha256"
du -sh PaneTide.app "$archive"
echo "$out/PaneTide.app"

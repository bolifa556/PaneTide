#!/bin/bash
# Embedded in the signed app and used for local installation tests. No Python, private keys or admin rights.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 077
source_dir="$(cd "$(dirname "$0")" && pwd -P)"
dest="$HOME/Applications/PaneTide.app"
legacy="$HOME/Library/Application Support/dev.panetide.desktop"
state="$HOME/.panetide/desktop"
[[ ! -L "$HOME/.panetide" && ! -L "$legacy" ]] || exit 1
if [[ ! -e "$state" && -d "$legacy" ]]; then state="$legacy"; fi
pin="$state/installed-signing.sha256"
bundle=dev.panetide.desktop
# Public certificate digest only. Never use a new release as its own trust anchor.
expected=053df2f7a9e5e6e3406f757faa30787574f883d7114efb33766bb5e67d8f7e73
fail() { echo "$1" >&2; exit 1; }
mode=${1:-install}
token=${2:-}
requested=${3:-}
pid=${4:-}
case "$mode" in
  install) ;;
  verify-update|apply-update)
    [[ "$token" =~ ^[a-f0-9-]{36}$ && "$requested" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail '更新请求无效。'
    parent="$(dirname "$source_dir")"
    dest="$parent/PaneTide.app"
    [[ "$source_dir" == "$parent/.panetide-update-$token" && -d "$dest" && -w "$parent" ]] || fail '请把应用移到可写目录后重试。'
    [[ "$mode" != apply-update || "$pid" =~ ^[1-9][0-9]*$ ]] || fail '无法确认当前进程。'
    ;;
  *) fail '无法识别安装方式。' ;;
esac
[[ -d "$source_dir/PaneTide.app" && ! -L "$source_dir/PaneTide.app" ]] || fail '请在解压后的文件夹中运行安装程序。'
[[ ! -L "$dest" && ! -L "$state" && ! -L "$pin" ]] || fail '安装位置异常，未覆盖。'
if [[ "$mode" == install ]]; then mkdir -p "$HOME/Applications"; fi
if [[ -e "$pin" ]]; then
  [[ -f "$pin" && "$(cat "$pin")" == "$expected" ]] || fail '已记录的签名身份不一致，未更新。'
fi
work="$(mktemp -d "$(dirname "$dest")/.panetide.XXXXXXXX")"
installed=()
replaced=0
launch=0
cleanup() {
  rc=$?
  trap - EXIT
  set +e
  if [[ -d "$work/previous.app" ]]; then
    if [[ "$rc" != 0 ]]; then
      for ((j=0; j<replaced; j++)); do
        mv -f "$work/old-$j" "${installed[j]}" || exit 1
      done
      if [[ -e "$dest" ]]; then mv "$dest" "$work/failed.app" || exit 1; fi
      mv "$work/previous.app" "$dest" || exit 1
      /usr/bin/touch -c "$dest" || true
    fi
  fi
  if [[ "$mode" == apply-update && "$launch" == 1 ]]; then
    if [[ "$rc" != 0 ]]; then /usr/bin/open -n "$dest" --args --panetide-rollback || true; fi
    rm -rf "$source_dir"
  fi
  rm -rf "$work"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
verify_bundle() {
  local app="$1" cert="$work/$2-cert" digest leaf rule
  [[ "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" == "$bundle" ]] || fail '应用标识不匹配。'
  codesign --verify --strict --deep "$app"
  codesign -d --extract-certificates="$cert" "$app" 2>/dev/null
  [[ -f "${cert}0" ]] || fail '应用缺少签名证书。'
  digest="$(shasum -a 256 "${cert}0")"
  [[ "${digest%% *}" == "$expected" ]] || fail '签名证书不匹配，未覆盖。'
  leaf="$(shasum -a 1 "${cert}0")"
  rule="identifier \"$bundle\" and certificate leaf = H\"${leaf%% *}\""
  [[ "$(codesign -dr- "$app" 2>/dev/null)" == "designated => $rule" ]] || fail '应用身份要求已变化。'
  codesign --verify --strict -R "=$rule" "$app"
}
ditto "$source_dir/PaneTide.app" "$work/PaneTide.app"
verify_bundle "$work/PaneTide.app" new
version="$(plutil -extract CFBundleShortVersionString raw "$work/PaneTide.app/Contents/Info.plist")"
if [[ -e "$dest" ]]; then
  verify_bundle "$dest" old
  if [[ "$mode" == install ]] && /usr/sbin/lsof -t "$dest/Contents/MacOS/panetide" >/dev/null 2>&1; then
    fail '请先保存草稿并退出 PaneTide，再运行安装程序。'
  fi
fi
if [[ "$mode" != install ]]; then
  [[ "$requested" == "$version" && "$(lipo -archs "$work/PaneTide.app/Contents/MacOS/panetide")" == "$(uname -m)" ]] || fail '下载的程序版本或架构与发布信息不符。'
  # First launch from a portable ZIP has no installed pin yet. Both existing
  # and incoming bundles have passed the same compiled certificate requirement.
  [[ "$state" != "$legacy" ]] || fail '请先完成旧数据迁移后再更新。'
fi
mkdir -p "$HOME/.panetide"
if [[ "$state" = "$legacy" ]]; then
  if pgrep -x panetide >/dev/null && [[ "$HOME" = "$(dscl . -read "/Users/$(id -un)" NFSHomeDirectory | cut -d' ' -f2-)" ]]; then fail '请退出 PaneTide 后更新。'; fi
  state="$HOME/.panetide/desktop"
  mv "$legacy" "$state"
  pin="$state/installed-signing.sha256"
fi
mkdir -p "$state"
chmod 700 "$state"
if [[ ! -e "$pin" ]]; then
  (set -C; printf '%s\n' "$expected" > "$pin")
fi
# Refresh only accounts that installed the helper. Other accounts keep no
# extracted executable or credential. Verify the app and helper independently.
module="$work/PaneTide.app/Contents/Resources/PaneTide-Network.ptplugin.gz"
[[ -f "$module" && ! -L "$module" ]] || fail '安装包缺少网络增强组件。'
installed=()
[[ ! -L "$state/accounts" ]] || fail '账户目录异常，未更新。'
for scope in "$state" "$state"/accounts/*; do
  [[ -d "$scope" && ! -L "$scope" ]] || continue
  if [[ "$scope" != "$state" && ! "${scope##*/}" =~ ^[a-f0-9]{64}$ ]]; then continue; fi
  path="$scope/network-v1/panetide-network"
  [[ ! -L "$scope/network-v1" && ! -L "$path" ]] || fail '网络组件目录异常，未更新。'
  [[ -f "$path" ]] || continue
  if [[ ! -f "$work/network" ]]; then
    gzip -dc "$module" > "$work/network" || fail '网络组件解压失败。'
    chmod 700 "$work/network"
    leaf="$(shasum -a 1 "$work/new-cert0")"
    codesign --verify --strict -R "=identifier \"dev.panetide.desktop.network\" and certificate leaf = H\"${leaf%% *}\"" "$work/network" || fail '网络组件签名不匹配，未更新。'
  fi
  if ! cmp -s "$path" "$work/network"; then
    index=${#installed[@]}
    cp "$path" "$work/old-$index"
    cp "$work/network" "$work/update-$index"
    installed+=("$path")
  fi
done
if [[ "$mode" == verify-update ]]; then exit 0; fi
if [[ "$mode" == apply-update ]]; then
  # All checks and copies are complete. The parent can now flush the editor
  # and terminate normally. Never signal the old process or use admin rights.
  (set -C; printf '%s' "$version" > "$source_dir/prepared")
  for ((n=0;n<300;n++)); do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 0.2
  done
  if kill -0 "$pid" 2>/dev/null; then fail '当前应用尚未退出。'; fi
  launch=1
  verify_bundle "$dest" previous
fi
if [[ -e "$dest" ]]; then mv "$dest" "$work/previous.app"; fi
mv "$work/PaneTide.app" "$dest"
for ((i=0; i<${#installed[@]}; i++)); do
  mv -f "$work/update-$i" "${installed[i]}" || fail '网络增强更新失败，已保留原应用。'
  replaced=$((i+1))
done
if [[ "$launch" == 1 ]]; then
  /usr/bin/open -n "$dest" --args "--panetide-update=$token" || fail '无法启动更新版本。'
  for ((n=0;n<240;n++)); do
    if [[ -f "$source_dir/healthy" && "$(cat "$source_dir/healthy")" == "$version" ]]; then break; fi
    if [[ -f "$source_dir/starting" ]] && ! kill -0 "$(cat "$source_dir/starting")" 2>/dev/null; then break; fi
    sleep 0.25
  done
  if [[ ! -f "$source_dir/healthy" || "$(cat "$source_dir/healthy")" != "$version" ]]; then
    if [[ -f "$source_dir/starting" ]]; then
      child="$(cat "$source_dir/starting")"
      if [[ "$child" =~ ^[1-9][0-9]*$ ]] && [[ "$(ps -p "$child" -o command=)" == "$dest/Contents/MacOS/panetide --panetide-update=$token" ]]; then
        kill -TERM "$child" 2>/dev/null || true
      fi
    fi
    fail '新版本启动失败，正在恢复。'
  fi
fi
if [[ -f "$state/network-source" && ! -L "$state/network-source" ]]; then rm "$state/network-source"; fi
echo "已安装 PaneTide ${version}，签名校验通过。"
echo "$dest"
if [[ -t 1 ]]; then open -R "$dest"; fi

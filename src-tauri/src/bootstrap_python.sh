# Only used when the target lacks a usable interpreter. All release values
# come from the application. No shell profile or system installation changes.
set -eu
umask 077
base=$1
parent=$2
version=$3
url=$4
expected=$5
final="$parent/python-$version"
tools="$base/toolchain"
die() { printf '%s\n' "$*" >&2; exit 1; }
hash_file() {
  if command -v sha256sum >/dev/null; then
    digest=$(sha256sum < "$1")
  else
    digest=$(shasum -a 256 < "$1")
  fi
  printf '%s' "${digest%% *}"
}
occupied() { die "目录已被占用，请另选环境位置 · $final"; }
verify() {
  [ -x "$1/bin/python3" ] && "$1/bin/python3" -I -B -c 'import sqlite3, ssl, sys, zlib; assert ".".join(map(str,sys.version_info[:3]))==sys.argv[1]' "$version" ||
    die 'Python 自检失败，请检查系统版本或选择允许执行的目录'
}
case "$parent" in /*) ;; *) die '请选择完整的环境目录';; esac
[ "$parent" != / ] || die '请选择用户可写的环境目录'
case "$parent" in *:*|*/../*|*/..) die '环境路径无效';; esac
[ ! -L "$base" ] && [ ! -L "$tools" ] || die 'PaneTide 环境目录无效'
mkdir -p "$tools" "$parent" || die "无法创建环境目录 · $parent"
[ -w "$parent" ] || die "目录不可写 · $parent"
[ ! -L "$final" ] || occupied
if [ -e "$final" ]; then
  marker="$final/runtime/.panetide-python"
  [ -d "$final" ] && [ -f "$marker" ] && [ ! -L "$marker" ] && [ -x "$final/runtime/bin/python3" ] || occupied
  [ "$(cat "$marker")" = "$expected $(hash_file "$final/runtime/bin/python3")" ] || occupied
  verify "$final/runtime"
else
  command -v curl >/dev/null || die '缺少 curl，无法下载 Python'
  command -v tar >/dev/null || die '缺少 tar，无法解压 Python'
  command -v sha256sum >/dev/null || command -v shasum >/dev/null || die '缺少安装包校验程序'
  stage=$(mktemp -d "$parent/.panetide-python.XXXXXXXX") || die "无法写入 · $parent"
  trap 'rm -rf -- "$stage"' EXIT
  trap 'exit 1' HUP INT TERM
  curl -q -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 240 --retry 1 --output "$stage/runtime.tgz" "$url" ||
    die "Python 下载失败，请检查与 GitHub 的连接（curl $?）"
  [ "$(hash_file "$stage/runtime.tgz")" = "$expected" ] || die 'Python 安装包校验失败'
  mkdir "$stage/root"
  tar -xzf "$stage/runtime.tgz" -C "$stage/root" --strip-components=1 || die 'Python 解压失败，请检查磁盘空间'
  verify "$stage/root"
  printf '%s %s\n' "$expected" "$(hash_file "$stage/root/bin/python3")" > "$stage/root/.panetide-python"
  # Claim the target atomically. Never merge with a directory from another install.
  mkdir "$final" 2>/dev/null || occupied
  if ! mv "$stage/root" "$final/runtime"; then
    rmdir "$final" 2>/dev/null || true
    die '无法保存 Python 运行环境'
  fi
fi
link="$tools/python3"
exe="$final/runtime/bin/python3"
if [ -L "$link" ] && [ ! -e "$link" ]; then
  case "$(readlink "$link")" in */python-*/runtime/bin/python3) unlink "$link";; esac
fi
if [ ! -e "$link" ] && [ ! -L "$link" ]; then
  ln -s "$exe" "$link" || die '无法关联 Python 运行环境'
fi
[ -L "$link" ] && [ "$(readlink "$link")" = "$exe" ] || die '此位置已有其他 Python 环境，请重新检测'
"$link" -I -B -c 'import sqlite3, ssl, sys; print("PT_PYTHON_READY",sys.version.split()[0])'

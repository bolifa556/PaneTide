# Sourced only for distribution builds. Stripping symbols does not remove
# Rust's source paths in panic messages. Keep the useful relative locations
# without embedding the builder's home, volume or cache name in either app.
# Cargo's encoded flags keep paths containing spaces as a single argument.
panetide_release_paths() {
  local sep=$'\x1f' flags="${CARGO_ENCODED_RUSTFLAGS:-}" source flag
  if [[ -z "$flags" && -n "${RUSTFLAGS:-}" ]]; then
    flags="${RUSTFLAGS// /$sep}"
  fi
  for source in "$HOME" "${CARGO_HOME:-}" "$PANETIDE_CACHE" "$root"; do
    [[ "$source" = /* && "$source" != / ]] || continue
    flag="--remap-path-prefix=$source=/build/panetide"
    flags="${flags:+$flags$sep}$flag"
  done
  export CARGO_ENCODED_RUSTFLAGS="$flags"
}
panetide_check_paths() {
  python3 - "$1" "$HOME" "$PANETIDE_CACHE" "$root" <<'PY'
import sys
from pathlib import Path
data = Path(sys.argv[1]).read_bytes()
if any(s.encode() in data for s in sys.argv[2:] if s.startswith("/") and len(s)>4):
    sys.exit("发现本机构建路径，已停止打包。")
PY
}

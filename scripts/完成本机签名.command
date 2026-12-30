#!/bin/bash
# Run explicitly in Finder when ready to authorize codesign.
set -eu
cd "$(dirname "$0")/.."
echo "即将用本机保存的 PaneTide 签名身份完成打包。"
echo "系统如需验证，请在 macOS 自己的窗口中操作。取消将保留原有版本。"
bash scripts/build-macos.sh --finish
echo "签名和校验已完成。"
open -R "$PWD/output/PaneTide.app"

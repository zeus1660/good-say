#!/bin/bash
# Launch the unsigned local BF16 preview without replacing an installed GoodSay.
set -euo pipefail

repo_dir="$(cd "$(dirname "$0")/.." && pwd)"
stage_dir="${GOODSAY_VOICE_STAGE_DIR:-$HOME/xianmu/zsk/no1/goodsay/mac/实时同声传译/.p0-mac}"
bundle="$repo_dir/src-tauri/target/release/bundle/macos/妙话·GoodSay.app"
python="$stage_dir/.venv/bin/python"
model="$stage_dir/models/qwen3-tts-1.7b-base-bf16"
worker="$repo_dir/build-tools/mac-local-voice-worker.py"

for path in "$bundle/Contents/MacOS/goodsay-tauri" "$python" "$model/goodsay-model-source.json" "$worker"; do
  if [[ ! -e "$path" ]]; then
    printf '缺少本机试听依赖：%s\n' "$path" >&2
    exit 1
  fi
done

preview_dir="$(mktemp -d "${TMPDIR:-/tmp}/goodsay-voice-preview.XXXXXX")"
trap 'rm -rf "$preview_dir"' EXIT
preview_app="$preview_dir/GoodSay-Voice-Preview.app"
cp -R "$bundle" "$preview_app"
/usr/libexec/PlistBuddy -c 'Set :CFBundleIdentifier com.miaohua.desktop.voice-preview' "$preview_app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c 'Set :CFBundleName GoodSay Voice Preview' "$preview_app/Contents/Info.plist"

export GOODSAY_DEV_VOICE_PYTHON="$python"
export GOODSAY_DEV_VOICE_SCRIPT="$worker"
export GOODSAY_DEV_VOICE_MODEL="$model"
"$preview_app/Contents/MacOS/goodsay-tauri"

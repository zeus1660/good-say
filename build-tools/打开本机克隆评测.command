#!/bin/bash
set -euo pipefail
repo_dir="$(cd "$(dirname "$0")/.." && pwd)"
exec /bin/bash "$repo_dir/build-tools/run-mac-voice-preview.sh"

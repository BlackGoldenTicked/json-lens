#!/bin/bash
# 无头跑 JSON Lens 的浏览器端基准，把 <pre id="out"> 里的结果打出来。
# 用法：bench/headless.sh [stage] [mb]   stage: parse | graph | tree | open
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
STAGE="${1:-parse}"
MB="${2:-2}"
PROFILE="$(mktemp -d)"
trap 'rm -rf "$PROFILE"' EXIT
URL="file://${HERE}/bench.html?stage=${STAGE}&mb=${MB}"
"$CHROME" --headless=new --disable-gpu --no-first-run --no-default-browser-check \
  --user-data-dir="$PROFILE" --virtual-time-budget=180000 --dump-dom "$URL" 2>/dev/null \
  | awk '/<pre id="out">/{flag=1;sub(/^.*<pre id="out">/,"")} flag{print} /<\/pre>/{flag=0}' \
  | sed 's/^BS//; s/BE$//'

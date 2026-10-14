#!/bin/bash
# Starts Pipeline Board on macOS. The app is not signed by an Apple developer account, so the first run clears the
# download quarantine and gives the binary a local (ad-hoc) signature, which Apple Silicon needs before it will run.
cd "$(dirname "$0")" || exit 1
if [ "$(uname -m)" = "arm64" ]; then BIN="./PipelineBoard-arm64"; else BIN="./PipelineBoard-intel"; fi
xattr -dr com.apple.quarantine . 2>/dev/null
chmod +x "$BIN"
codesign --force --sign - "$BIN" 2>/dev/null
echo "Pipeline Board is running at http://localhost:8090 — keep this window open (or quit from Settings)."
exec "$BIN"

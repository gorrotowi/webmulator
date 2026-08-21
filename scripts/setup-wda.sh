#!/usr/bin/env bash
# Build WebDriverAgent (iOS control plane) and launch it on a booted
# simulator. WDA exposes the Appium REST API on localhost:8100, which
# WebMulator uses to inject touch/keys into iOS simulators.
#
# Usage:
#   ./scripts/setup-wda.sh [device-name]     # e.g. "iPhone 16 Pro" (default: first booted)
#
# Requires: Xcode, a booted simulator. Builds take a few minutes the first time.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WDA_DIR="$ROOT/wda"
WDA_REPO="https://github.com/appium/WebDriverAgent.git"
DERIVED="/tmp/wda-dt"
WDA_APP="$DERIVED/Build/Products/Debug-iphonesimulator/WebDriverAgentRunner-Runner.app"

# 1. pick the simulator
NAME="${1:-}"
if [ -z "$NAME" ]; then
  NAME="$(xcrun simctl list devices booted --json | python3 -c "
import json,sys
d=json.load(sys.stdin)
for rt,devs in d.get('devices',{}).items():
    for dev in devs:
        if dev.get('state')=='Booted':
            print(dev['name']); sys.exit()
" || true)"
fi
if [ -z "$NAME" ]; then
  echo "No booted simulator. Boot one first (e.g. xcrun simctl boot 'iPhone 16 Pro')."
  exit 1
fi
UDID="$(xcrun simctl list devices available --json | python3 -c "
import json,sys
d=json.load(sys.stdin)
for rt,devs in d.get('devices',{}).items():
    for dev in devs:
        if dev['name']=='$NAME':
            print(dev['udid']); sys.exit()
")"
echo "Target: $NAME ($UDID)"

# 2. clone WDA if needed
if [ ! -d "$WDA_DIR/WebDriverAgent.xcodeproj" ]; then
  echo "Cloning WebDriverAgent…"
  git clone --depth 1 "$WDA_REPO" "$WDA_DIR"
fi

# 3. build the Runner
echo "Building WebDriverAgentRunner (first build takes a few minutes)…"
xcodebuild -project "$WDA_DIR/WebDriverAgent.xcodeproj" \
  -scheme WebDriverAgentRunner \
  -configuration Debug \
  -destination "generic/platform=iOS Simulator" \
  -derivedDataPath "$DERIVED" \
  build

# 4. make sure the simulator is booted, install + run WDA via the test harness
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || true
xcrun simctl install "$UDID" "$WDA_APP"
echo "Launching WebDriverAgent on $NAME…"
xcodebuild -project "$WDA_DIR/WebDriverAgent.xcodeproj" \
  -scheme WebDriverAgentRunner \
  -configuration Debug \
  -destination "id=$UDID" \
  -derivedDataPath "$DERIVED" \
  test-without-building &
WDA_PID=$!

# 5. wait for the HTTP endpoint
echo "Waiting for http://localhost:8100 …"
for i in $(seq 1 60); do
  if curl -s -m 2 http://localhost:8100/wda/screen >/dev/null 2>&1; then
    echo "WebDriverAgent is UP (pid $WDA_PID) — WebMulator will detect it automatically."
    exit 0
  fi
  sleep 2
done
echo "Timed out waiting for WDA. Check xcodebuild output for errors."
exit 1

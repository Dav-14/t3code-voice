#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
xcodegen generate
device=$(xcrun simctl list devices available -j | python3 -c '
import json, sys
choices = [(int(runtime.split("iOS-")[1].split("-")[0]), device["udid"])
           for runtime, devices in json.load(sys.stdin)["devices"].items() if "iOS-" in runtime
           for device in devices if device["name"].startswith("iPhone")]
if not choices or max(choices)[0] < 18:
    sys.exit("Install an iPhone simulator with iOS 18 or newer")
print(max(choices)[1])')
xcodebuild -project T3Voice.xcodeproj -scheme T3Voice \
  -destination "platform=iOS Simulator,id=$device" test

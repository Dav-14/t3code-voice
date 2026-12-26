#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tag=${1:?Supply an ios-vX.Y.Z tag}
number=$(cd ci && python3 -B -c 'import sys, sidestore; print(sidestore.version(sys.argv[1]))' "$tag")
: "${RUNNER_TEMP:?}" "${GITHUB_REPOSITORY:?}" "${GITHUB_RUN_NUMBER:?}"
work=$(mktemp -d "$RUNNER_TEMP/voice.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
output="$RUNNER_TEMP/sidestore"
mkdir "$output"
xcodegen generate
xcodebuild -project T3Voice.xcodeproj -scheme T3Voice -configuration Release \
  -derivedDataPath "$work/build" -destination 'generic/platform=iOS' -sdk iphoneos \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO \
  MARKETING_VERSION="$number" CURRENT_PROJECT_VERSION="$GITHUB_RUN_NUMBER" build
app="$work/build/Build/Products/Release-iphoneos/T3Voice.app"
lipo "$app/T3Voice" -verify_arch arm64
lipo "$app/PlugIns/T3VoiceWidget.appex/T3VoiceWidget" -verify_arch arm64
mkdir "$work/Payload"
ditto "$app" "$work/Payload/T3Voice.app"
ditto -c -k --norsrc --keepParent "$work/Payload" "$output/T3Voice.ipa"
cp App/Assets.xcassets/AppIcon.appiconset/icon.png "$output/icon.png"
release_date=$(git log -1 --format=%cs)
python3 -B ci/sidestore.py "$output" "$GITHUB_REPOSITORY" "$tag" "$release_date"
(cd "$output" && shasum -a 256 -c SHA256SUMS)

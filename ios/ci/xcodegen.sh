#!/bin/bash
set -euo pipefail

# The upstream archive includes both Intel and Apple Silicon executables.
work=$(mktemp -d "${RUNNER_TEMP:?}/xcodegen.XXXXXXXX")
cd "$work"
curl --fail --silent --show-error --location --retry 2 --max-time 120 \
  https://github.com/yonaskolb/XcodeGen/releases/download/2.49.1/xcodegen.zip -o xcodegen.zip
echo "85a9fc411a8d0c1679093b9cd56f6cc4d6b360758eb8a0819cc730e10730f63b  xcodegen.zip" | shasum -a 256 -c -
unzip -q xcodegen.zip
test -x ./xcodegen/bin/xcodegen
echo "$work/xcodegen/bin" >> "${GITHUB_PATH:?}"

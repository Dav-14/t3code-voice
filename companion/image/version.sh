#!/usr/bin/env bash
set -eu
# Stable releases only. Keep the same grammar in Flux's ImagePolicy.
number='(0|[1-9][0-9]*)'
pattern="^voice-v$number[.]$number[.]$number$"
if [[ ! ${1:-} =~ $pattern || ${#1} -gt 128 ]]; then
  echo 'Expected a stable voice-vMAJOR.MINOR.PATCH tag' >&2
  exit 1
fi
printf '%s\n' "${1#voice-v}"

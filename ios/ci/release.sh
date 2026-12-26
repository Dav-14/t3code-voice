#!/bin/bash
set -euo pipefail
tag=${GITHUB_REF_NAME:?}
export GH_REPO=${GITHUB_REPOSITORY:?}
here=$(cd "$(dirname "$0")" && pwd)
cd "${1:?Supply the downloaded artifact directory}"
export PYTHONDONTWRITEBYTECODE=1
python3 -c 'import sys; sys.path.insert(0,sys.argv[1]); import sidestore; sidestore.version(sys.argv[2])' "$here" "$tag"
sha256sum --check SHA256SUMS
assets=(T3Voice.ipa icon.png source.json SHA256SUMS)
releases=$(gh release list --limit 100 --json tagName,isDraft,isLatest)
draft=$(jq -r --arg tag "$tag" '.[] | select(.tagName == $tag) | .isDraft' <<<"$releases")
if [[ "$draft" != false ]]; then
  latest=$(jq -r '.[] | select(.isLatest) | .tagName' <<<"$releases")
  if [[ -n "$latest" ]]; then
    python3 - "$here" "$tag" "$latest" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
from sidestore import version
def parts(tag):
    return tuple(map(int, version(tag).split(".")))
if parts(sys.argv[2]) <= parts(sys.argv[3]):
    sys.exit("Refusing to move the SideStore source back to an older version")
PY
  fi
  if [[ -z "$draft" ]]; then
    gh release create "$tag" --verify-tag --draft --title "T3 Voice ${tag#ios-v}" \
      --notes "Unsigned iPhone build for SideStore. Requires a T3 Voice companion." "${assets[@]}"
    draft=true
  fi
fi
# Check the actual remote bytes before changing the catalog. Never overwrite an asset.
remote=$(mktemp -d)
trap 'rm -rf "$remote"' EXIT
gh release download "$tag" --dir "$remote"
python3 - "$here" "$remote" <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from sidestore import matches
if not matches(Path.cwd(), Path(sys.argv[2])):
    sys.exit("Remote files differ from the verified artifact. Inspect the release before retrying.")
PY
if [[ "$draft" == true ]]; then
  gh release edit "$tag" --verify-tag --draft=false --latest
fi

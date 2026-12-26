"""Exercise the release entry point with a local stand-in for GitHub."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("release.sh").resolve()
FAKE_GH = """#!/bin/bash
set -eu
case "$1 $2" in
  'release list') cat "$FAKE_REMOTE/list.json" ;;
  'release create')
    test "$3" = "ios-v1.2.3"
    test "$4" = "--verify-tag"
    test "$5" = "--draft"
    echo create >> "$FAKE_REMOTE/events"
    cp T3Voice.ipa icon.png source.json SHA256SUMS "$FAKE_REMOTE/"
    echo '[{"tagName":"ios-v1.2.3","isLatest":false,"isDraft":true}]' > "$FAKE_REMOTE/list.json"
    ;;
  'release edit')
    test "$5" = "--draft=false"
    test "$6" = "--latest"
    echo publish >> "$FAKE_REMOTE/events"
    echo '[{"tagName":"ios-v1.2.3","isLatest":true,"isDraft":false}]' > "$FAKE_REMOTE/list.json"
    ;;
  'release view') echo false ;;
  'release download')
    test "$4" = "--dir"
    for f in T3Voice.ipa icon.png source.json SHA256SUMS; do cp "$FAKE_REMOTE/$f" "$5/"; done
    ;;
  *) exit 3 ;;
esac
"""


@unittest.skipUnless(shutil.which("jq") and shutil.which("sha256sum"), "Linux release tools required")
class Release(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.remote = self.root / "remote"
        self.remote.mkdir()
        (self.remote / "list.json").write_text("[]")
        gh = self.root / "gh"
        gh.write_text(FAKE_GH)
        gh.chmod(0o700)
        self.package = self.root / "output"
        self.package.mkdir()
        checks = []
        for name in ("T3Voice.ipa", "source.json", "icon.png"):
            data = name.encode()
            (self.package / name).write_bytes(data)
            checks.append(f"{hashlib.sha256(data).hexdigest()}  {name}\n")
        (self.package / "SHA256SUMS").write_text("".join(checks))

    def publish(self):
        env = dict(PATH=str(self.root) + os.pathsep + os.environ["PATH"],
                   FAKE_REMOTE=str(self.remote), GITHUB_REF_NAME="ios-v1.2.3",
                   GITHUB_REPOSITORY="sample/voice")
        return subprocess.run(["bash", str(SCRIPT), str(self.package)], env=env,
                              capture_output=True, text=True, check=False)

    def test_exact_replay_does_not_publish_twice(self):
        for _ in range(2):
            run = self.publish()
            self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual((self.remote / "events").read_text(), "create\npublish\n")
        (self.remote / "T3Voice.ipa").write_bytes(b"changed")
        self.assertNotEqual(self.publish().returncode, 0)
        self.assertEqual((self.remote / "events").read_text(), "create\npublish\n")

    def test_unverified_draft_cannot_be_published(self):
        for file in self.package.iterdir():
            shutil.copy(file, self.remote)
        (self.remote / "list.json").write_text('[{"isDraft":true,"tagName":"ios-v1.2.3"}]')
        (self.remote / "icon.png").write_bytes(b"unexpected")
        self.assertNotEqual(self.publish().returncode, 0)
        self.assertFalse((self.remote / "events").exists())
        shutil.copy(self.package / "icon.png", self.remote)
        self.assertEqual(self.publish().returncode, 0)
        self.assertEqual((self.remote / "events").read_text(), "publish\n")

    def test_wrong_bytes_stop_before_upload(self):
        (self.package / "T3Voice.ipa").write_bytes(b"changed")
        self.assertNotEqual(self.publish().returncode, 0)
        self.assertFalse((self.remote / "events").exists())

    def test_a_delayed_tag_does_not_replace_a_newer_release(self):
        (self.remote / "list.json").write_text('[{"isLatest":true,"tagName":"ios-v1.10.0"}]')
        self.assertNotEqual(self.publish().returncode, 0)
        self.assertFalse((self.remote / "events").exists())

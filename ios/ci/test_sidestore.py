import json
import plistlib
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

import sidestore


class SideStorePackage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.ipa = self.root / "T3Voice.ipa"
        self.icon = self.root / "icon.png"
        self.icon.write_bytes(b"png")

    def build(self, platform="iphoneos", widget=True, version="1.2.3", profile=False):
        with ZipFile(self.ipa, "w") as archive:
            for name in ["T3Voice", "T3VoiceWidget"] if widget else ["T3Voice"]:
                path = "Payload/T3Voice.app/"
                bundle = "co.joombo.t3voice"
                if name.endswith("Widget"):
                    path += "PlugIns/T3VoiceWidget.appex/"
                    bundle += ".widget"
                info = dict(CFBundleIdentifier=bundle, CFBundleExecutable=name,
                            CFBundleShortVersionString=version, CFBundleVersion="17",
                            DTPlatformName=platform, MinimumOSVersion="18.0",
                            NSMicrophoneUsageDescription="Voice input")
                archive.writestr(path + "Info.plist", plistlib.dumps(info))
                archive.writestr(path + name, b"binary")
            if profile:
                archive.writestr("Payload/T3Voice.app/embedded.mobileprovision", b"private")

    def source(self):
        return sidestore.source(self.ipa, "Example/voice", "ios-v1.2.3", "2026-12-25")

    def test_feed_matches_device_package(self):
        self.build()
        data = self.source()
        app = data["apps"][0]
        release = app["versions"][0]
        self.assertEqual(app["bundleIdentifier"], "co.joombo.t3voice")
        self.assertEqual(release["size"], self.ipa.stat().st_size)
        self.assertEqual(release["version"], "1.2.3")
        self.assertEqual(release["downloadURL"], "https://github.com/Example/voice/releases/download/ios-v1.2.3/T3Voice.ipa")
        self.assertEqual(app["appPermissions"]["privacy"], {"NSMicrophoneUsageDescription": "Voice input"})
        self.assertIn("/latest/download/source.json", data["sourceURL"])
        self.assertEqual(self.source(), data)

    def test_invalid_packages_never_produce_a_feed(self):
        for options in [dict(widget=False), dict(platform="iphonesimulator"), dict(version="1.2.2"), dict(profile=True)]:
            with self.subTest(options=options):
                self.build(**options)
                with self.assertRaises(ValueError):
                    self.source()

    def test_tag_is_a_release_version(self):
        for tag in ["main", "ios-v1.2", "ios-v1.2.3-beta", "ios-v1.02.3"]:
            with self.assertRaises(ValueError):
                sidestore.version(tag)

    def test_replay_checks_all_assets(self):
        self.build()
        sidestore.write_feed(self.root, "Example/voice", "ios-v1.2.3", "2026-12-25")
        manifest = (self.root / "SHA256SUMS").read_text()
        self.assertEqual(len(manifest.splitlines()), 3)
        self.assertEqual(json.loads((self.root / "source.json").read_text()), self.source())
        self.assertTrue(sidestore.matches(self.root, self.root))
        other = self.root / "other"
        other.mkdir()
        self.assertFalse(sidestore.matches(self.root, other))


if __name__ == "__main__":
    unittest.main()

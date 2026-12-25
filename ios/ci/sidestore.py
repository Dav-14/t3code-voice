"""Generate a SideStore source from the actual unsigned iPhone archive."""
import argparse
import hashlib
import json
import plistlib
import re
from datetime import date
from pathlib import Path
from zipfile import ZipFile

ASSETS = ("T3Voice.ipa", "icon.png", "source.json")
APP = "Payload/T3Voice.app/"
WIDGET = APP + "PlugIns/T3VoiceWidget.appex/"


def version(tag):
    if not re.fullmatch(r"ios-v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", tag):
        raise ValueError("Expected a release tag such as ios-v1.2.3")
    return tag[5:]


def inspect(ipa, expected):
    with ZipFile(ipa) as archive:
        files = archive.namelist()
        if len(set(files)) != len(files) or archive.testzip() is not None:
            raise ValueError("Corrupt or duplicate archive entries")
        if any(not name.startswith("Payload/") or ".." in name.split("/") or
               name.endswith("embedded.mobileprovision") for name in files):
            raise ValueError("Unexpected archive path or provisioning profile")
        if any(name.startswith("Payload/") and name != "Payload/" and
               not name.startswith(APP) for name in files):
            raise ValueError("Only T3Voice.app belongs in Payload")
        bundles = []
        for path, identifier in [(APP, "co.joombo.t3voice"), (WIDGET, "co.joombo.t3voice.widget")]:
            if path + "Info.plist" not in files:
                raise ValueError(f"Missing {path}Info.plist")
            info = plistlib.loads(archive.read(path + "Info.plist"))
            if (info["CFBundleIdentifier"] != identifier or info["DTPlatformName"] != "iphoneos"
                    or info["CFBundleShortVersionString"] != expected
                    or archive.getinfo(path + info["CFBundleExecutable"]).file_size == 0):
                raise ValueError(f"Wrong device bundle, version or executable in {path}")
            bundles.append(info)
        if bundles[0]["CFBundleVersion"] != bundles[1]["CFBundleVersion"]:
            raise ValueError("App and widget build numbers differ")
        return bundles


def source(ipa, repository, tag, released):
    if not re.fullmatch(r"[a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+", repository):
        raise ValueError("Expected GitHub owner/repository")
    number = version(tag)
    app, widget = inspect(ipa, number)
    base = f"https://github.com/{repository}/releases"
    url = f"{base}/download/{tag}"
    permissions = {key: value for info in (app, widget) for key, value in info.items()
                   if key.endswith("UsageDescription")}
    description = "Assistant vocal pour T3 Code sur iPhone. Nécessite un compagnon T3 Voice."
    entry = dict(version=number, date=date.fromisoformat(released).isoformat(),
                 buildVersion=app["CFBundleVersion"], minOSVersion=app["MinimumOSVersion"],
                 downloadURL=f"{url}/{ipa.name}", size=ipa.stat().st_size,
                 localizedDescription=description)
    # Older clients read the latest version directly on the app.
    item = dict(name="T3 Voice", bundleIdentifier=app["CFBundleIdentifier"],
                developerName=repository.split("/")[0], localizedDescription=description,
                version=number, versionDate=entry["date"], versionDescription=description,
                downloadURL=entry["downloadURL"], size=entry["size"],
                iconURL=f"{url}/icon.png", tintColor="796BFF", versions=[entry],
                appPermissions=dict(entitlements=[], privacy=permissions))
    return dict(name="T3 Voice", identifier=repository.replace("/", ".").lower() + ".ios",
                sourceURL=f"{base}/latest/download/source.json", apps=[item], news=[])


def digest(path):
    with path.open("rb") as f:
        checksum = hashlib.sha256()
        for block in iter(lambda: f.read(1024 * 1024), b""):
            checksum.update(block)
        return checksum.hexdigest()


def write_feed(folder, repository, tag, released):
    data = source(folder / "T3Voice.ipa", repository, tag, released)
    if not (folder / "icon.png").is_file():
        raise ValueError("Missing source icon")
    (folder / "source.json").write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (folder / "SHA256SUMS").write_text("".join(f"{digest(folder / name)}  {name}\n" for name in ASSETS))


def matches(folder, other):
    if {p.name for p in other.iterdir()} != {*ASSETS, "SHA256SUMS"}:
        return False
    return all((other / name).is_file() and digest(folder / name) == digest(other / name)
               for name in (*ASSETS, "SHA256SUMS"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("folder", type=Path)
    parser.add_argument("repository")
    parser.add_argument("tag")
    parser.add_argument("date")
    args = parser.parse_args()
    write_feed(args.folder, args.repository, args.tag, args.date)

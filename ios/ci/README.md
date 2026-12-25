# iPhone builds and SideStore

## Download a candidate

Changes to iOS files or the workflow on `main` and same-repository pull
requests produce a test artifact on a macOS 26 Intel runner. The device build
still targets arm64. Select the matching commit under **Actions → iOS**.

Once the workflow is on the default branch, sign in to GitHub and select
**Actions → iOS → Run workflow** on the revision to test. Check the commit
and wait for Build, simulator Tests and distribution Tests to pass. Download
the **SideStore** artifact within seven days. Extract the outer ZIP and run
`shasum -a 256 -c SHA256SUMS` on macOS in the extracted directory.
[Install the unsigned T3Voice.ipa](../README.md#install-a-native-build-with-sidestore)
on a test iPhone. The manual run uses version 0.1.0 on a branch and never
publishes. The catalog links work only after a corresponding release.

CI checks the SHA-256 of XcodeGen 2.49.1 before running it.
Build checks both arm64 executables, device metadata and the embedded widget.
The simulator runs XCTest separately. Distribution tests exercise synthetic
archives and a simulated GitHub release. On Linux, run
`python3 -B -m unittest discover -s ios/ci` from the repository root with
Python 3, Bash, jq and sha256sum installed.

## Publish an approved version

1. Use a public repository dedicated to iOS releases or reserve its **Latest**
   release for iOS. Another product taking that slot breaks catalog updates.
   The IPA, icon, checksums and catalog will be public. Keep personal settings,
   pairing files, Apple credentials and the transcript archive out of the build.
2. Protect tags matching `ios-v*`. Configure the **sidestore** environment with
   a required reviewer and restrict it to trusted release tags. Enable the
   repository Actions variable `PUBLISH_SIDESTORE` by setting it to `true`
   only after these controls are in place. The workflow uses GitHub's job token.
3. With release authorization, push a new tag in the form `ios-v1.2.3` on
   the reviewed commit. While Release awaits approval, download the artifact
   from that tag run, check its hashes and complete the
   [device checks](../README.md#device-qualification). Approve only that run.
4. Release downloads that artifact, verifies checksums, creates a draft,
   downloads its assets and compares every file before publishing as Latest.
   Check the public catalog and IPA from a signed-out client. In SideStore,
   add the repository URL followed by `/releases/latest/download/source.json`
   under **Sources**. A public source requires no GitHub credentials on the phone.

For a network interruption, inspect the draft and retry only the failed Release
job with the same artifact. An identical draft can resume. A published version
with matching bytes is already complete. Different files, missing assets or a
newer catalog block publication. Investigate before issuing a new version.
Leave existing assets and tags intact. Disable the variable to stop future
publication. A release does not update the companion or renew device signatures.

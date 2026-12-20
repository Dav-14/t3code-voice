# T3 Voice for the private T3 Desktop preview

The **T3 Voice** button in a server thread opens a French voice panel. It uses the
thread's environment. Voice can operate across that environment's projects through
the companion's credentials. Selecting a thread does **not** limit the voice tools
to that thread, attach its transcript, or transfer an active iPhone call. Desktop
pairs as a separate device. CarPlay continues the iPhone's existing call.

## Build a development copy

Use the [Agents workspace preview](https://github.com/Dav-14/agents/tree/0581c382d4ce280daadde1c0d4224ee193c87a47/tools/t3code/workspace-preview)
and a fresh T3 source checkout. The commands below run from the Voice fork with
sibling repositories named `agents` and `t3code`. Use Node 26.14.0 and pnpm 12.26.0
for T3. The companion also runs on Node 22.18 or later.

```sh
git -C ../t3code checkout --detach 7d83e0cad934e53da313b1e4e410695d9706669d
git -C ../t3code apply --index ../agents/tools/t3code/workspace-preview/feature.patch
node desktop/apply.mjs ../t3code
cd ../t3code
pnpm install --frozen-lockfile
node scripts/update-release-package-versions.ts 0.1.17-preview.20261220.1
node --run build:desktop:bundle
```

The installer checks the exact staged preview tree and refuses tracked working
changes or conflicting files. It adds the Electron bridge, client and header
control in the working tree. Use the same public Connect configuration and
platform prerequisites as the private preview. Do not reuse the original build
receipt. The overlay changes the tree, so release qualification needs a new review,
manifest, version, matching server and Desktop builds and integration test run for
that version. No change to the Agents publication workflow is required for local
development. This repository does not supply a signed installer.

## Connect

1. On the T3 server, build the [companion](../companion/README.md) with
   `cd companion && npm ci && npm run build`. Set it up against the local T3 server
   and run `t3-voice serve` on **127.0.0.1:8787**. In Kubernetes, the processes
   must share a network namespace, for example as containers in one pod. A service
   in another pod or a VS Code workspace Job has a different loopback. Keep the
   device store private and persistent. Configure a supported voice engine.
2. Connect Desktop to that environment. Enable preview tunnels in the server
   settings and policy. The session needs orchestration and terminal operation
   rights and a route capable of minting a media ticket. The control disappears
   when the environment disconnects or permission is lost.
3. In a server thread, select **T3 Voice**. Run the displayed
   `t3-voice pair --desktop <fingerprint>` command in a trusted terminal under the
   same account and configuration as the companion. Only authorize the fingerprint
   from your own window. Click **Confirmer** within five minutes. The command uses
   a SHA-256 fingerprint. The random code and device token stay in Electron's main
   process memory, scoped to the environment. Re-pair after quitting Desktop.
   Revoke obsolete devices with `t3-voice devices list` and `t3-voice devices revoke ID`.
4. Select **Parler** and grant microphone access. Check that the selected server
   answers, toggle mute, then select **Terminer**. Closing the panel stops capture.
   If a control request fails, capture stops locally. Remote cleanup is best effort
   during an outage and the companion's timeout still applies.

## Network and verification

Like the VS Code action, Electron checks shared loopback and otherwise requests
a forward through `LoopbackTunnel`. The current T3 route, including T3 Connect,
supplies the ticket for `/api/preview/tunnel`. A failed probe never falls back to
the workstation. Desktop manages the shared forward in its ports list. It can
remain open after a call. No SSH key, workspace attachment, public Voice URL or
new relay endpoint is needed for Desktop. The iPhone still needs its HTTPS route.

Only pairing, SDP and session controls use the tunnel. Audio travels from the
Desktop WebRTC peer to the voice provider. Networks that block that path may
prevent calls even when VS Code works. There is no additional TURN service or
automatic call recovery here. Server-side tunnel revocation alone is not a
guarantee that an established WebRTC peer has closed. Revoke the Voice device to
withdraw its independent companion access.

From the fork run `node --test desktop/voice.test.ts` and the companion checks.
With the overlay applied, run these checks from T3:

```sh
pnpm exec vp test run apps/desktop/src/ipc/methods/voiceIpc.test.ts apps/server/src/preview/PreviewTunnel.test.ts --maxWorkers=1
```

Before rollout verify a real remote Connect route with 8787 occupied locally,
a denied tunnel, device revocation, actual microphone playback, cancellation
while connecting, and an iPhone call remaining independent. Never authorize a
test device on a production server.

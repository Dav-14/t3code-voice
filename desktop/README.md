# T3 Voice for desktop

Use T3 Voice from Windows or macOS with an existing [voice companion](../companion/README.md) reachable over HTTPS. The companion handles the same voice engine, T3 actions and spoken confirmations as it does for the iPhone app.

## Pair and talk

1. Start `T3 Voice.exe` on Windows or open `T3 Voice.app` on macOS.
2. Run `t3-voice pair` on the server that hosts the companion. Capture the QR code as an image, then paste it into T3 Voice or choose the image file. You can also paste the link decoded from the QR code. The code works once and expires in five minutes. Delete any saved screenshot after pairing.
3. Click **Parler** and grant microphone access in the operating system. Wait until the app shows **Micro ouvert**. The app uses the system's default audio devices.
4. Click **Couper le micro** to mute, or **Terminer** to end the conversation. Locking or suspending the computer ends the call.

The pairing token is stored using the macOS Keychain or Windows DPAPI. **Oublier le jumelage** removes it from this computer. To revoke the device on the server, run `t3-voice devices` and then `t3-voice devices revoke <id>`.

## Activity, settings and history

On Windows and macOS, a companion that enables two-speaker recovery receives
a copy of the speech text after call cleanup. The main process binds it to the
current call. It skips copies over 32,768 UTF-16 units. If the server is down,
the client keeps the latest failed copy in memory for one retry at the next
eligible call. Forgetting the pairing or quitting discards it. Recovery only
extends compatible, existing Voice history. It cannot change Brain or approve
an action. Locking, suspending or quitting the app can stop capture before the final upload.

- **Activité T3** shows threads waiting for input or approval, running threads and threads finished in the last 24 hours. Use **Actualiser** to request a fresh view.
- **Réglages vocaux** controls the assistant name, instructions, answer length, Codex model, reasoning effort and voice. Changes apply on the next call. Use **Écouter la voix** to hear a sample before saving. An audio preview uses the ChatGPT plan and never opens the microphone.
- **Transcription en direct** shows speech as the voice engine sends it. **Effacer de l’écran** clears this view. **Historique vocal** reads saved transcripts from this pairing and can delete them or request a private archive where the companion supports manual export. The history is tied to the pairing, so each device has its own entries.
- **Mini-compagnon** keeps a translucent window above other apps with the real microphone state and call controls. **Agrandir** restores the full view without interrupting the call. Press **Ctrl+Shift+Space** on Windows or **⌘+Shift+Space** on macOS to bring T3 Voice forward when the app is running and the shortcut is available. Start the microphone with **Parler**.

The pairing screen follows the system appearance. The voice screen uses the iPhone app’s dark palette. The Windows and macOS apps use the system audio route. The iPhone’s Live Activity, Face ID and Apple system controls remain iOS integrations.

The desktop app supports companion
addresses with a reverse-proxy path when the proxy strips that prefix before
forwarding requests to the companion. If your companion is private, connect this
computer to the network that can reach it before generating a pairing code.

## Develop and package

From this directory, using Node.js 22.18 or newer:

```sh
npm ci
npm test
npm run lint
npm start
npm run build
```

`npm run build` creates an unsigned portable build under `out/`. It targets the current platform and CPU by default. From another build host, set `T3_VOICE_BUILD_PLATFORM` to `darwin` or `win32` and `T3_VOICE_BUILD_ARCH` to `arm64` or `x64`. Package on macOS for its native ASAR integrity support. Signed distribution requires Windows signing or Apple signing and notarization.

To validate a package, launch it on the target OS and pair against a separate test companion. Check that the OS requests microphone permission, both directions of audio work, mute sends silence, and ending a call, locking the screen or quitting stops capture. Toggle the mini-companion both ways during a muted and an unmuted call and check the window’s opacity, bounds and audio. Confirm voice previews play without asking for microphone access, then check settings and transcript history on the test companion. Restart and confirm the pairing survives, then revoke the test device and confirm the desktop reports the refusal.

The desktop shell uses [Electron's security model](https://www.electronjs.org/docs/latest/tutorial/security) and [OS-backed encryption](https://www.electronjs.org/docs/latest/api/safe-storage). QR decoding stays local, and the renderer receives audio negotiation data through a restricted IPC API.

Desktop CI runs the tests and packages both Windows targets in one Linux job. A macOS job packages both Mac targets.

# T3 Voice iOS app

The iPhone app of t3code-voice: it pairs with a `t3-voice` companion and starts voice
conversations behind Face ID. See the spec in issue #15.

Swift / SwiftUI, iOS 18 or later. Build it on a Mac with Xcode and
[XcodeGen](https://github.com/yonaskolb/XcodeGen): see "iOS app" in `AGENTS.md`.

## Pair this iPhone

Run `t3-voice pair` on the companion and display its single-use QR code privately.
On the first screen, edit the phone name if needed, then frame the code within
five minutes. The camera pauses while you edit the name or read the help.
If camera access was denied, open Settings from the scanner and allow access.
Return to the app to scan. Generate a new code if the previous one expired.

## Voice preferences

Tap the circle to start a conversation. The nine bars show recent levels from
the louder audio track. The label identifies the microphone or the assistant.
Mute, speaker and end controls scroll with the circle above the activity list.
Reduce Motion keeps the waveform still.

Open the gear and set **Nom de l’assistant** to change the title on save and
the spoken identity on the next call. Clear it to restore T3 Voice. Choose a response length and edit the style
instructions (up to 1,200 UTF-16 code units). Tap **Enregistrer**. Reset restores the
companion defaults in the editor and takes effect only after saving. Each pairing has its
own preferences, including when you start the next session from Siri. A running session
keeps its initial settings.

Codex lists its voices and the reasoning efforts supported by each model. The voice
selects a timbre. The model and effort apply to the Codex thread that handles delegated
requests. They do not change the audio model, the T3 project defaults or the API engine.
If the catalog is unavailable you can still edit the prompt and restore defaults.
Keep private information out of the instructions. The companion sends them to the
engine alongside the fixed tool, confirmation and read-back rules. Style instructions
cannot set the audio engine’s silence threshold or guarantee interruption timing.

### Listen before saving

Select a voice (including **Par défaut**) and tap **Écouter la voix**. After Face ID
or the device passcode, the companion asks Codex to say a short French phrase.
Update the companion before installing this app. Older companions reject the
new bidirectional offer. The preview sends synthetic silence to keep Codex
playback moving without requesting microphone access or opening an input node.
Each preview uses Codex quota. It leaves the draft unsaved and creates no history.
Tap the speaker beside **Écouter la voix** before or during a sample to switch
between the iPhone loudspeaker and the receiver or connected headphones. Indigo
means loudspeaker. Each finished preview resets this choice. Live calls have
their own speaker control.

Tap **Arrêter**, change voice, close settings or put the app in the background to
stop. The preview has a 15-second limit. The companion provides no end-of-speech
event, so the control can remain active after the phrase ends. Finish any live
conversation before previewing. Stop the preview before starting a call with Siri.

On an iPhone, verify playback with microphone access denied, default and unsaved
voices, cancellation during connection, and a subsequent live call with microphone
access restored. Check that the preview creates no history entry or Live Activity.

### Server-managed integrations

T3 tasks use the skills and MCP tools configured in their environment. The
server manages archival. Ask the operator to change future exports. Previously
archived copies are retained separately.

## Companion restarts

With a compatible companion, the app checks the session every five seconds
and when WebRTC closes. After a confirmed server restart it opens a fresh
call on the same pairing, keeps mute and the displayed transcript, and resets
speaker output. The new session does not replay commands or inherit the
earlier model context. Its history entry is separate. Tap End to cancel.

After three failed checks the app closes the stale microphone. It tries up
to twelve status checks during an outage and only starts recovery within
90 seconds. If the pairing changes, access is revoked or the new call fails,
start a call manually. Older companions have no automatic recovery.

## Voice history

Tap **Conversation vocale** to read both speakers when the audio channel supplies text.
Clearing this view removes the local copy. The next session also clears it.
After the session ends, use **⋯ → Historique vocal** to open or delete a server transcript.
For devices enrolled in two-speaker archival, new history entries label your words
as **Vous** and replies as **Assistant**. Other entries contain replies only.
History excludes audio recordings. **Incomplet** marks interrupted two-speaker
calls, including recovered checkpoints. Text the engine never sent or the
server had no time to save may be missing. The length limit is marked separately.
When the companion enables two-speaker recovery, the iPhone offers its copy of
each session after hangup or reconnection. Only speech text is sent to the same
pairing. The phone skips copies over 32,768 UTF-16 units. It keeps up to two
pending copies in memory and retries a transient failure once at the next call
boundary. Clearing the local transcript removes pending copies. Quitting the
app loses them. Recovery updates companion history only and never authorizes an action.

The companion keeps up to 100 entries per pairing for 30 days. Delete sensitive entries
before forgetting the companion. A new pairing cannot access the previous history.

If settings or history are unavailable on an older companion, update the companion
before using these screens.

## Start a conversation

Each way to start runs the same flow: Face ID, then the start sound, then you talk. When the
iPhone is locked, iOS asks for Face ID to unlock it. The app does not ask a second time if
that unlock used Face ID less than 10 seconds before; after an unlock with the passcode, it
asks again.
When a conversation already runs, starting again does nothing.

- **In the app**: tap the middle of the voice circle above your conversations.
- **Siri**: say "Dis Siri, T3 Voix". "Dis Siri, parler à T3 Voix" works too. With Siri in
  English, say "Hey Siri, talk to T3 Voice".
- **Control Center**: open Control Center, tap "+" (top left), then "Ajouter une commande",
  and pick "Parler à T3" under T3 Voice.
- **Action Button**: in Settings > Action Button, swipe to "Raccourci", tap "Choisir un
  raccourci", and pick "Parler à T3" under T3 Voice. You can also swipe to "Commandes" and
  pick the same control as in Control Center.

Open the app once after installing it: iOS lists its Siri phrase and its shortcut only after
the first launch.

## Automatic call archives

When your server has enabled archival for this pairing, the sidecar queues
both speakers’ words after a Codex call. The server worker filters the text
and writes one raw note. There is no manual export in sidecar mode. Previews
and API fallback calls create no raw note. Deleting history leaves existing
archives intact.

## Install a native build with SideStore

1. Follow the [SideStore installation guide](https://docs.sidestore.io/docs/installation/install.html).
   Initial setup requires a computer. Keep the pairing file private. Check the
   [account limits](https://docs.sidestore.io/docs/faq) before adding the app and widget.
2. Keep the existing installation until you have a recovery path. For a first
   test, use an authorized test iPhone. Get the [device IPA](ci/README.md) from the intended build.
   Extract any outer artifact ZIP. Keep the IPA itself intact.
3. Connect the local VPN required by your SideStore setup. In **My Apps**, use
   **+** to select the IPA. Keep the app extension if SideStore offers a choice.
   If signing fails, check available app IDs and signing capacity. Removing the
   extension prevents a full test of the widget and Live Activities.
4. Switch back to the network or VPN that reaches your test companion. Open T3
   Voice and pair with it. If the two VPNs conflict, test each operation separately.
5. When a trusted source is available, add its catalog URL in **Sources**.
   Verify the app identity and version before installing an update. A catalog
   update does not renew the signature of an installed app.

### Device qualification

Record the build revision, iOS version and pass or fail for each check. Omit
account identifiers, pairing data and private text from the report.

- Start from the center of the circle. Verify Face ID, microphone access, the
  connection state, live audio levels, mute, speaker, AirPods and hang-up.
- Check VoiceOver, larger text, Reduce Motion, Siri, a locked screen, the widget,
  Control Center and Live Activity controls. Pause while talking and interrupt a
  reply. Confirm that stopping speech leaves the task running.
- Save a voice, model, effort and prompt. Verify they apply at the next start.
  With synthetic replies, enable a test Brain on the server and close a new session. Check the
  private archive and the reference in `raw`. Verify that older sessions remain
  untouched. Export one manually, retry and check that only one copy exists.
  Disable the server route and verify that the next session creates no archive. Delete
  the history entry and confirm that the independent copy remains.
- Install a second version from the source. Verify pairing and preferences.
  Separately refresh the app from SideStore without a computer. Verify the new
  expiration date and reconnect to the companion after restoring the network.

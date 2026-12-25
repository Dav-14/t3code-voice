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

### Choose GitHub repositories

Open **Réglages vocaux → Dépôts GitHub → Compétences et Brain**. Both choices
start at **Aucun**. Choose either role, both, or neither and tap **Enregistrer**.
Saving these choices is independent of saving or resetting voice preferences.
Select **Aucun** again to disconnect a role.

- **Compétences** supplies skills for the next Codex reasoning session. The
  project's `AGENTS.md` and `CLAUDE.md` remain in place.
- **Brain** enables automatic archival when you confirm **Enregistrer et activer**.
  Each new session with assistant text is archived when it closes. The raw replies
  stay in a private folder outside the repository. Only a reference goes into
  the Brain’s `raw` area. The archive excludes audio and user turns. Replies may
  quote private information. Nothing is automatically promoted to validated
  knowledge. Selecting **Aucun** stops future exports and keeps existing copies.
  Earlier conversations are never backfilled automatically.

The operator prepares trusted local checkouts on the server. The phone lists repositories approved for
each role. If a list is empty, ask the operator to configure a repository for
that role and reopen the screen. If a saved choice becomes unavailable, replace
it or choose **Aucun**. Older companions need an update to show these choices.

## Voice history

Tap **Réponses de T3** to expand captions when the audio channel supplies text.
Clearing this view removes the local copy. The next session also clears it.
After the session ends, use **⋯ → Historique vocal** to open or delete a server transcript.
The companion saves only the assistant’s transcript events, without audio or user turns.
Replies may quote user information. Text can be missing if the engine does not send
it, or if the companion stops before closing the session. A partial entry is marked.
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

## Archive an older transcript or retry an export

Open **⋯ → Historique vocal** and select a closed conversation. Read the assistant's
replies before tapping **Archiver manuellement pour le Brain**. This option appears when the
companion reports that export is available. If absent, check the companion version
and the selected Brain repository.

Confirm only if you want to retain an independent private copy. The iPhone sends
the session ID through the authenticated route. The companion prepares the copy
outside the repository. The app confirms the private archive only. It cannot
confirm a Git commit, push or knowledge promotion.

If the connection drops, retry on the same entry. If the companion reports a
conflict, check the existing copy before proceeding. Deleting the history entry
or waiting for it to expire does not remove a copy already exported.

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
  With synthetic replies, enable a test Brain and close a new session. Check the
  private archive and the reference in `raw`. Verify that older sessions remain
  untouched. Export one manually, retry and check that only one copy exists.
  Select **Aucun** and verify that the next session creates no archive. Delete
  the history entry and confirm that the independent copy remains.
- Install a second version from the source. Verify pairing and preferences.
  Separately refresh the app from SideStore without a computer. Verify the new
  expiration date and reconnect to the companion after restoring the network.

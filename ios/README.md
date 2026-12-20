# T3 Voice iOS app

The iPhone app of t3code-voice: it pairs with a `t3-voice` companion and starts voice
conversations behind Face ID. See the spec in issue #15.

Swift / SwiftUI, iOS 18 or later. Build it on a Mac with Xcode and
[XcodeGen](https://github.com/yonaskolb/XcodeGen): see "iOS app" in `AGENTS.md`.

## Start a conversation

Each way to start runs the same flow: Face ID, then the start sound, then you talk. When the
iPhone is locked, iOS asks for Face ID to unlock it. The app does not ask a second time if
that unlock used Face ID less than 10 seconds before; after an unlock with the passcode, it
asks again.
When a conversation already runs, starting again does nothing.

- **In the app**: the "Parler" button.
- **Siri**: say "Dis Siri, T3 Voix". "Dis Siri, parler à T3 Voix" works too. With Siri in
  English, say "Hey Siri, talk to T3 Voice".
- **Control Center**: open Control Center, tap "+" (top left), then "Ajouter une commande",
  and pick "Parler à T3" under T3 Voice.
- **Action Button**: in Settings > Action Button, swipe to "Raccourci", tap "Choisir un
  raccourci", and pick "Parler à T3" under T3 Voice. You can also swipe to "Commandes" and
  pick the same control as in Control Center.

Open the app once after installing it: iOS lists its Siri phrase and its shortcut only after
the first launch.

## Continue on a Bluetooth car kit

This uses the standard iPhone build and Bluetooth Hands-Free Profile (HFP).
It adds no CarPlay scene and needs no CarPlay entitlement. Test while parked
with CarPlay disconnected and the car paired for Bluetooth calls. A music-only
Bluetooth connection does not provide a microphone.

1. Start a conversation on the iPhone. Connect the car kit during the call.
2. If iOS has not switched automatically, tap **Audio mains libres** (or the
   current device name) and select the car. Reopen the menu to refresh it.
   **Automatique (iOS)** clears the input preference.
3. Check that the car name appears after both audio directions switch. Ask a
   follow-up with the phone locked. Verify the microphone and speakers in the
   car, no second start sound, and no new session on the companion.
4. Repeat while muted. Disconnect the car while listening. The existing
   headset-loss policy mutes the call when iOS reports the HFP device lost.
   Reconnecting must not unmute it. Explicitly resume when ready.

A vehicle may switch away from HFP when wired or wireless CarPlay starts.
This path only handles Bluetooth call audio. Apple's CarPlay voice-control
requirements still apply for recording through CarPlay.

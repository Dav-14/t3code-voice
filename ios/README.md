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

## Optional outgoing CallKit prototype

For a personal device build, run `xcodegen generate --spec project-callkit.yml`
in `ios/`, choose your signing team for the app and widget in Xcode and run the
T3Voice scheme on the iPhone. The default `xcodegen` build keeps ordinary
Bluetooth calling. Use a recent iOS SDK with the Bluetooth HFP option.

This experiment registers the outgoing WebRTC conversation as **T3 Voice · IA**
after authentication and microphone permission. CallKit owns audio activation.
The build has no incoming calls, PushKit registration, phone numbers, CarPlay
scene or CarPlay entitlement. It asks iOS to omit these calls from Recents.
System calling controls and audio routing in a car depend on iOS and the
vehicle. This is not a qualification for CarPlay or distribution.

Test while parked with a test companion:

1. Cancel Face ID or deny the microphone. Check no system call appears.
2. Start a conversation. Check that the call connects once and the microphone
   stays muted if muted during setup. Lock the phone and connect CarPlay.
   Check the audio route, both audio directions and a spoken follow-up.
3. Toggle mute on the phone and in system call controls. Test hangup in
   both places, while connecting and while live. Verify the microphone
   closes, the Live Activity disappears and the companion closes the session.
4. Repeat with a remote goodbye, a failed connection, an incoming phone
   call and a vehicle disconnect. Check that audio never resumes unmuted
   after a headset loss and a new session can start after hangup.

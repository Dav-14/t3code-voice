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

## Continue a conversation in CarPlay

Start and authenticate on the iPhone before driving. Open T3 Voice in CarPlay while
that conversation is still running. The scene observes the same session, including
mute changes from the phone and Live Activity. It offers microphone and end controls.
Disconnecting the display leaves the call running. A closed call, a lost WebRTC
connection or a terminated app cannot be resumed. Opening CarPlay alone never starts
a microphone or asks for authentication.

### Enable the optional build

1. Request the **voice-based conversational** category through
   [Apple CarPlay](https://developer.apple.com/carplay/). Apple decides eligibility.
   In particular, confirm that the phone-first, continuation-only flow meets Apple's
   voice-first launch requirement. Review the [CarPlay Developer Guide](https://developer.apple.com/download/files/CarPlay-Developer-Guide.pdf)
   before submission. Only show voice status and controls during a call. Keep responses
   spoken and release the audio session when the call ends.
2. Use an Apple Developer Program team with approval for the app's explicit App ID.
   Enable the capability and regenerate development and distribution profiles with
   `com.apple.developer.carplay-voice-based-conversation`. A free personal team cannot
   supply this managed entitlement. Check the signed app and embedded profile before
   TestFlight or App Review. Leave the widget entitlement unchanged.
3. With the iOS 26.4 SDK or newer, run `xcodegen generate --spec project-carplay.yml`
   in `ios/`. Open the generated project, select the team and approved bundle ID, and
   match the widget bundle ID prefix. Run the T3Voice tests with Command-U. The CarPlay
   category requires iOS 26.4 or newer. Running `xcodegen` with the default spec again
   restores the standard iOS 18 phone build without the CarPlay scene or entitlement.

### Verify with CarPlay Simulator and a parked vehicle

Use a test companion. Check the display in CarPlay Simulator, then verify the actual
microphone and output on a signed iPhone with wired and wireless CarPlay.

- Open with no session. Expect “Aucune conversation en cours”, no audio and no Face ID.
- Start on the phone and ask a question. Lock the phone, connect, then ask a follow-up
  that relies on the first answer. Verify both audio directions and a single session,
  with no second start sound. Repeat while connecting, muted and on speaker.
- Toggle mute on each surface. Check that the other surfaces follow. Disconnect and
  reconnect while muted. The microphone must remain muted. An iPhone speaker override
  is released on attachment. iOS chooses the route, which can vary with headsets.
- End on CarPlay, then repeat with phone end, voice end and a dropped connection.
  Check that recording stops, the controls disappear and reconnecting stays idle.
- Check Siri and incoming-call interruptions, locking, switching CarPlay apps and
  returning to the phone. Verify audio recovery and microphone privacy on hardware
  before release. This feature adds no automatic call recovery.

// A voice conversation from "Parler" to its end, through the session controller with a fake
// Face ID, a fake WebRTC call and a fake network: the states the user sees, what is sent to
// the companion, and when the microphone is closed.

import XCTest
@testable import T3Voice

@MainActor
final class VoiceSessionControllerTests: XCTestCase {
    private let paired = CompanionConnection(
        companionURL: URL(string: "https://voice.example.com")!,
        token: "device-token-1"
    )
    private let opened = response(201, json: #"{"sessionId":"s1","sdp":"v=0 answer"}"#)

    private var transport: FakeTransport!
    private var store: InMemoryConnectionStore!
    private var authenticator: FakeAuthenticator!
    private var calls: [FakeVoiceCall] = []
    private var feedback: FakeFeedback!
    private var controller: VoiceSessionController!

    override func setUp() async throws {
        transport = FakeTransport()
        store = InMemoryConnectionStore(paired)
        authenticator = FakeAuthenticator()
        calls = []
        feedback = FakeFeedback()
        controller = makeController()
    }

    private var call: FakeVoiceCall { calls[0] }

    private func startLiveSession() async {
        transport.responses = [opened, response(204)]
        await controller.start()
        await call.emit(.sessionStarted)
    }

    // MARK: Starting

    func testAfterFaceIDTheOfferGoesToTheCompanionAndTheSessionIsLiveOnceItStarted() async throws {
        transport.responses = [opened]

        await controller.start()

        XCTAssertEqual(controller.state, .connecting)
        XCTAssertEqual(call.acceptedAnswer, "v=0 answer")
        let request = try XCTUnwrap(transport.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url, URL(string: "https://voice.example.com/sessions"))
        XCTAssertEqual(transport.jsonBody(of: request), ["sdp": "v=0 offer", "timeZone": "Europe/Paris"])

        await call.emit(.sessionStarted)

        XCTAssertEqual(controller.state, .live(muted: false))
        XCTAssertEqual(feedback.shown, [.authenticating, .connecting, .live(muted: false)])
    }

    func testWithoutFaceIDNothingStarts() async {
        authenticator.allows = false

        await controller.start()

        XCTAssertEqual(controller.state, .idle)
        XCTAssertTrue(calls.isEmpty)
        XCTAssertTrue(transport.requests.isEmpty)
        XCTAssertEqual(feedback.shown, [.authenticating, .idle])
    }

    func testWithoutPairingNeitherFaceIDNorTheMicrophoneIsAsked() async {
        store.connection = nil

        await controller.start()

        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(authenticator.askCount, 0)
        XCTAssertTrue(calls.isEmpty)
        XCTAssertTrue(transport.requests.isEmpty)
        XCTAssertTrue(feedback.shown.isEmpty)
    }

    func testEveryStartAsksForFaceIDAgain() async {
        await startLiveSession()
        await controller.end()
        transport.responses = [opened]

        await controller.start()

        XCTAssertEqual(authenticator.askCount, 2)
    }

    func testStartingAgainDuringASessionDoesNothing() async {
        await startLiveSession()

        await controller.start()

        XCTAssertEqual(authenticator.askCount, 1)
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(controller.state, .live(muted: false))
    }

    func testARefusedMicrophoneSendsNothingAndSaysWhy() async {
        controller = makeController(callStartError: VoiceCallError.microphoneDenied)

        await controller.start()

        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(controller.lastFailure, .microphoneDenied)
        XCTAssertTrue(transport.requests.isEmpty)
        XCTAssertTrue(call.hungUp)
    }

    func testACompanionWithoutVoiceEndsTheAttemptAndSaysWhy() async {
        transport.responses = [response(503, json: #"{"error":"voice_unavailable"}"#)]

        await controller.start()

        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(controller.lastFailure, .voiceUnavailable)
        XCTAssertEqual(controller.lastFailure?.message, "La voix est indisponible sur le compagnon. Vérifie la connexion et le quota de Codex.")
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(feedback.shown, [.authenticating, .connecting, .ending(.error(.voiceUnavailable)), .idle])
    }

    func testAnUnexpectedAnswerOfTheCompanionGivesItsStatus() async {
        // A companion too old for voice sessions answers 404: it is there, but says no.
        transport.responses = [response(404)]

        await controller.start()

        XCTAssertEqual(controller.lastFailure, .companionRefused(status: 404))
        XCTAssertEqual(controller.lastFailure?.message, "Le companion a répondu une erreur (404).")
    }

    func testAnAnswerTheCallCannotApplyClosesTheSessionOnTheCompanion() async throws {
        controller = makeController(acceptError: VoiceCallError.failed)
        transport.responses = [opened, response(204)]

        await controller.start()

        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(controller.lastFailure, .callFailed)
        let delete = try XCTUnwrap(transport.requests.last)
        XCTAssertEqual(delete.httpMethod, "DELETE")
        XCTAssertEqual(delete.url, URL(string: "https://voice.example.com/sessions/s1"))
    }

    func testOverTheDailyBudgetTheStartSaysWhy() async {
        transport.responses = [response(403, json: #"{"error":"budget_reached"}"#)]

        await controller.start()

        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(controller.lastFailure, .budgetReached)
        XCTAssertEqual(controller.lastFailure?.message, "Le budget voix du jour est atteint. Réessaie demain.")
        XCTAssertTrue(call.hungUp)
    }

    func testANewStartForgetsThePreviousFailure() async {
        transport.responses = [response(503, json: #"{"error":"voice_unavailable"}"#)]
        await controller.start()
        transport.responses = [opened]

        await controller.start()

        XCTAssertNil(controller.lastFailure)
    }

    // MARK: Transcript

    func testConversationShowsBothSpeakersWithoutMirroredReplies() async {
        await startLiveSession()
        let messages = [
            #"{"type":"session.input_transcript.delta","delta":"Ma question"}"#,
            #"{"type":"session.output_transcript.delta","event_id":"a","delta":"Deux"}"#,
            #"{"type":"session.output_transcript.delta","event_id":"a","delta":"Deux"}"#,
            #"{"type":"response.output_audio_transcript.delta","delta":"Deux"}"#,
            #"{"type":"session.output_transcript.delta","delta":" appels."}"#,
            #"{"type":"session.output_transcript.done","transcript":"Deux appels."}"#,
            #"{"type":"session.output_transcript.delta","delta":"Terminé."}"#,
        ]
        for message in messages {
            if let event = VoiceCallEvent.decode(Data(message.utf8)) { await call.emit(event) }
        }
        XCTAssertEqual(controller.transcript, "Vous · Ma question\n\nAssistant · Deux appels.\n\nAssistant · Terminé.")
        XCTAssertEqual(transport.requests.count, 1)
        XCTAssertNil(VoiceCallEvent.decode(Data("invalid".utf8)))
        XCTAssertNil(VoiceCallEvent.decode(Data(#"{"type":"response.text.delta","delta":"ignore"}"#.utf8)))
    }

    func testCodexInputAndRealtimeOutputHaveIndependentStreams() async throws {
        await startLiveSession()
        for message in [
            #"{"type":"input_transcript.added","item":{"id":"a","text":"Ma"}}"#,
            #"{"type":"input_transcript.added","item":{"id":"a","text":"Ma"}}"#,

            #"{"type":"input_transcript.added","item":{"text":" question"}}"#,
            #"{"type":"session.input_transcript.delta","delta":"Ma question"}"#,
            #"{"type":"response.output_audio_transcript.delta","delta":"Oui."}"#,
            #"{"type":"input_transcript.added","item":{"text":"Merci."}}"#,
        ] {
            let event = try XCTUnwrap(VoiceCallEvent.decode(Data(message.utf8)))
            await call.emit(event)
        }
        XCTAssertEqual(controller.transcript, "Vous · Ma question\n\nAssistant · Oui.\n\nVous · Merci.")
        XCTAssertNil(VoiceCallEvent.decode(Data(#"{"type":"input_transcript.added","item":{"arguments":"ignore"}}"#.utf8)))
    }

    func testTranscriptSurvivesHangUpButNotANewSessionOrExplicitErase() async throws {
        await startLiveSession()
        let message = #"{"type":"response.output_audio_transcript.delta","delta":"Bonjour."}"#
        let event = try XCTUnwrap(VoiceCallEvent.decode(Data(message.utf8)))
        await call.emit(event)
        await controller.end()
        XCTAssertEqual(controller.transcript, "Assistant · Bonjour.")
        transport.responses = [opened]
        await controller.start()
        XCTAssertEqual(controller.transcript, "")
        await calls[1].emit(.sessionStarted)
        await call.emit(event)
        XCTAssertEqual(controller.transcript, "")
        await calls[1].emit(event)
        XCTAssertEqual(controller.transcript, "Assistant · Bonjour.")
        controller.clearTranscript()
        XCTAssertEqual(controller.transcript, "")
    }

    // MARK: Audio level

    func testMeterFollowsTheLouderSideOnlyDuringTheCurrentLiveCall() async {
        transport.responses = [opened, response(204), opened]
        await controller.start()
        await call.emit(.audioLevels(local: 0.6, remote: 0.2))
        XCTAssertEqual(controller.audioLevel, 0)

        await call.emit(.sessionStarted)
        await call.emit(.audioLevels(local: 0.6, remote: 0.2))
        XCTAssertEqual(controller.audioLevel, 0.6)
        XCTAssertEqual(controller.waveform.speaker, .microphone)
        await call.emit(.audioLevels(local: 0.03, remote: 0))
        XCTAssertGreaterThan(controller.waveform.bars[7], controller.waveform.bars[8])
        await call.emit(.audioLevels(local: 0.1, remote: 0.7))
        XCTAssertEqual(controller.audioLevel, 0.7)
        XCTAssertEqual(controller.waveform.speaker, .assistant)
        XCTAssertEqual(controller.waveform.bars[7], 0)
        for _ in 0..<9 { await call.emit(.audioLevels(local: 0, remote: 0)) }
        XCTAssertEqual(controller.waveform, VoiceWaveform())

        await controller.end()
        XCTAssertEqual(controller.audioLevel, 0)
        await controller.start()
        await calls[1].emit(.sessionStarted)
        await call.emit(.audioLevels(local: 1, remote: 1))
        XCTAssertEqual(controller.audioLevel, 0)
    }

    func testMeterHidesTheMicrophoneImmediatelyOnMuteButKeepsTheAssistant() async {
        await startLiveSession()
        transport.responses = [response(204), response(204)]
        await call.emit(.audioLevels(local: 0.9, remote: 0.1))
        await controller.toggleMute()
        XCTAssertEqual(controller.audioLevel, 0.1)
        await call.emit(.audioLevels(local: 0.9, remote: 0.3))
        XCTAssertEqual(controller.audioLevel, 0.3)
        await call.emit(.audioLevels(local: 1, remote: 0))
        XCTAssertEqual(controller.audioLevel, 0)
        await controller.toggleMute()
        await call.emit(.audioLevels(local: 0.8, remote: 0))
        XCTAssertEqual(controller.audioLevel, 0.8)
        XCTAssertEqual(feedback.startSounds, 1)
        XCTAssertEqual(transport.requests.count, 3)
    }

    func testMeterBoundsInvalidLevelsAndResetsWhenTheConnectionDrops() async {
        await startLiveSession()
        await call.emit(.audioLevels(local: -.infinity, remote: .nan))
        XCTAssertEqual(controller.audioLevel, 0)
        await call.emit(.audioLevels(local: -1, remote: 1.2))
        XCTAssertEqual(controller.audioLevel, 1)
        await call.emit(.lost)
        XCTAssertEqual(controller.audioLevel, 0)
    }

    // MARK: Mute

    func testMuteClosesTheMicrophoneAndTellsTheCompanion() async throws {
        await startLiveSession()
        transport.responses = [response(204)]

        await controller.toggleMute()

        XCTAssertEqual(controller.state, .live(muted: true))
        XCTAssertTrue(call.muted)
        let request = try XCTUnwrap(transport.requests.last)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url, URL(string: "https://voice.example.com/sessions/s1/events"))
        XCTAssertEqual(transport.jsonBody(of: request), ["type": "mute"])
        XCTAssertEqual(feedback.shown.last, .live(muted: true))
    }

    func testUnmuteOpensTheMicrophoneAgain() async {
        await startLiveSession()
        transport.responses = [response(204), response(204)]

        await controller.toggleMute()
        await controller.toggleMute()

        XCTAssertEqual(controller.state, .live(muted: false))
        XCTAssertFalse(call.muted)
        XCTAssertEqual(transport.requests.suffix(2).map { transport.jsonBody(of: $0) }, [["type": "mute"], ["type": "unmute"]])
    }

    func testMuteWorksEvenWhenTheCompanionDoesNotAnswer() async {
        // The microphone is what matters: the companion only counts the muted time as silence.
        await startLiveSession()
        transport.responses = []

        await controller.toggleMute()

        XCTAssertEqual(controller.state, .live(muted: true))
        XCTAssertTrue(call.muted)
    }

    func testRemovingTheAirPodsMutesInsteadOfSwitchingToThePhone() async throws {
        await startLiveSession()
        transport.responses = [response(204)]

        await call.emit(.headsetLost)

        XCTAssertEqual(controller.state, .live(muted: true))
        XCTAssertTrue(call.muted)
        XCTAssertEqual(transport.jsonBody(of: try XCTUnwrap(transport.requests.last)), ["type": "mute"])
    }

    func testRemovingTheAirPodsWhileMutedChangesNothing() async {
        await startLiveSession()
        transport.responses = [response(204)]
        await controller.toggleMute()
        let sent = transport.requests.count

        await call.emit(.headsetLost)

        XCTAssertEqual(controller.state, .live(muted: true))
        XCTAssertEqual(transport.requests.count, sent)
    }

    func testTheAirPodsStemMutesAndUnmutes() async {
        await startLiveSession()
        transport.responses = [response(204), response(204)]

        await call.emit(.headsetMuteChanged(muted: true))
        XCTAssertEqual(controller.state, .live(muted: true))
        XCTAssertTrue(call.muted)

        await call.emit(.headsetMuteChanged(muted: false))
        XCTAssertEqual(controller.state, .live(muted: false))
        XCTAssertFalse(call.muted)
    }

    func testTheStartSoundPlaysOnceWhenTheSessionGoesLive() async {
        await startLiveSession()
        transport.responses = [response(204), response(204)]

        await controller.toggleMute()
        await controller.toggleMute()

        XCTAssertEqual(feedback.startSounds, 1)
    }

    func testAirPodsTakenOutWhileConnectingMuteTheSessionOnceLive() async throws {
        transport.responses = [opened, response(204)]
        await controller.start()

        await call.emit(.headsetLost)
        XCTAssertEqual(controller.state, .connecting)
        await call.emit(.sessionStarted)

        XCTAssertEqual(controller.state, .live(muted: true))
        XCTAssertTrue(call.muted)
        XCTAssertEqual(transport.jsonBody(of: try XCTUnwrap(transport.requests.last)), ["type": "mute"])
    }

    func testMuteBeforeTheSessionIsLiveDoesNothing() async {
        transport.responses = [opened]
        await controller.start()

        await controller.toggleMute()

        XCTAssertEqual(controller.state, .connecting)
        XCTAssertFalse(call.muted)
        XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST"])
    }

    func testTheEndButtonWorksWhileMuted() async throws {
        await startLiveSession()
        transport.responses = [response(204), response(204)]
        await controller.toggleMute()

        await controller.end()

        XCTAssertEqual(controller.state, .idle)
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(try XCTUnwrap(transport.requests.last).httpMethod, "DELETE")
    }

    // MARK: Companion restarts

    private let monitored = response(201, json: #"{"sessionId":"s1","sdp":"answer","serverInstance":"a"}"#)
    private let restarted = response(200, json: #"{"active":false,"serverInstance":"b"}"#)
    private let replacement = response(201, json: #"{"sessionId":"s2","sdp":"new","serverInstance":"b"}"#)

    private func startMonitoredSession() async {
        transport.responses = [monitored]
        await controller.start()
        await call.emit(.sessionStarted)
    }

    func testHeartbeatRebuildsPeerAfterRestartWithoutReplayingSpeechOrUnmuting() async throws {
        await startMonitoredSession()
        transport.responses = [response(204), restarted, replacement, response(204)]
        await controller.toggleMute()
        await call.emit(.speech(.user, stream: .live, delta: "Avant", eventID: "one"))

        await controller.checkSession()

        let heartbeat = transport.requests[2]
        XCTAssertEqual(heartbeat.httpMethod, "GET")
        XCTAssertEqual(heartbeat.url?.path, "/sessions/s1")
        XCTAssertEqual(heartbeat.value(forHTTPHeaderField: "Authorization"), "Bearer device-token-1")
        XCTAssertEqual(heartbeat.cachePolicy, .reloadIgnoringLocalCacheData)
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(controller.state, .connecting)
        XCTAssertEqual(authenticator.askCount, 1)
        XCTAssertEqual(transport.jsonBody(of: transport.requests[3]), ["sdp": "v=0 offer", "timeZone": "Europe/Paris", "recoverFrom": "s1"])
        let newCall = try XCTUnwrap(calls.dropFirst().first)
        XCTAssertTrue(newCall.muted)
        XCTAssertEqual(newCall.acceptedAnswer, "new")
        await call.emit(.sessionClosed)
        await newCall.emit(.sessionStarted)
        XCTAssertEqual(controller.state, .live(muted: true))
        XCTAssertEqual(transport.requests.last?.url?.path, "/sessions/s2/events")
        await newCall.emit(.speech(.user, stream: .codex, delta: "Après", eventID: "one"))
        XCTAssertEqual(controller.transcript, "Vous · Avant\n\nVous · Après")
        await controller.end()
    }

    func testSessionStartedDuringAcceptKeepsTheHeartbeatInsteadOfAStartupTimeout() async {
        let scheduled = expectation(description: "Heartbeat scheduled")
        controller = makeController(startsDuringAccept: true, wait: { duration in
            XCTAssertEqual(duration, .seconds(5))
            scheduled.fulfill()
            throw CancellationError()
        })
        transport.responses = [monitored]
        await controller.start()
        await fulfillment(of: [scheduled], timeout: 3)
        XCTAssertEqual(controller.state, .live(muted: false))
        await controller.end()
    }

    func testExpiredRecoveryDoesNotReopenTheMicrophone() async {
        await startMonitoredSession()
        transport.responses = [restarted]
        await controller.checkSession(deadline: ContinuousClock().now - .seconds(1))
        XCTAssertEqual(controller.state, .idle)
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(calls.count, 1)
    }

    func testHeartbeatKeepsTheSameLivePeerOnTheSameServer() async {
        await startMonitoredSession()
        transport.responses = [response(200, json: #"{"active":true,"serverInstance":"a"}"#)]
        await controller.checkSession()
        XCTAssertEqual(controller.state, .live(muted: false))
        XCTAssertFalse(call.hungUp)
        XCTAssertEqual(calls.count, 1)
        await controller.end()
    }

    func testSessionClosedDuringRestartChecksInstanceBeforeReopening() async {
        await startMonitoredSession()
        transport.responses = [restarted, replacement]
        await call.emit(.sessionClosed)
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(calls.count, 2)
        XCTAssertEqual(controller.state, .connecting)
        await controller.end()
    }

    func testPeerClosingBeforeTheServerFinalizesHistoryClosesTheActiveCall() async {
        await startMonitoredSession()
        transport.responses = [response(200, json: #"{"active":true,"serverInstance":"a"}"#), response(204)]
        await call.emit(.sessionClosed)
        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST", "GET", "DELETE"])
    }

    func testSameInstanceNeverReopensAnEndedSession() async {
        await startMonitoredSession()
        transport.responses = [response(200, json: #"{"active":false,"serverInstance":"a"}"#)]
        await call.emit(.sessionClosed)
        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST", "GET"])
    }

    func testEndDuringHeartbeatPreventsReconnect() async {
        await startMonitoredSession()
        let transport = transport!, controller = controller!
        transport.responses = [response(204), restarted]
        transport.whileWaiting = { [unowned transport] in
            transport.whileWaiting = nil
            await controller.end()
        }
        await controller.checkSession()
        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST", "GET", "DELETE"])
    }

    func testRePairingDoesNotTransferTheCall() async {
        await startMonitoredSession()
        store.connection = CompanionConnection(companionURL: paired.companionURL, token: "other")
        await controller.checkSession()
        XCTAssertEqual(controller.lastFailure, .unauthorized)
        XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST", "DELETE"])
        XCTAssertTrue(call.hungUp)
    }

    func testTransientOutageBeforeRestartRetriesOnlyTheProbe() async {
        controller = makeController(wait: { duration in
            guard duration == .seconds(4) else { throw CancellationError() }
        })
        await startMonitoredSession()
        transport.responses = [response(503), restarted, replacement]
        await call.emit(.lost)
        XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST", "GET", "GET", "POST"])
        XCTAssertEqual(calls.count, 2)
        await controller.end()
    }

    func testOutageStopsRetryingAndClosesMicrophone() async {
        controller = makeController(wait: { duration in
            guard duration == .seconds(4) else { throw CancellationError() }
        })
        await startMonitoredSession()
        transport.responses = Array(repeating: response(503), count: 12)
        await call.emit(.lost)
        XCTAssertEqual(transport.requests.filter { $0.httpMethod == "GET" }.count, 12)
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(controller.lastFailure, .companionUnreachable)
    }

    // MARK: Ending

    func testTheEndButtonClosesTheMicrophoneAndTheSessionOnTheCompanion() async throws {
        await startLiveSession()

        await controller.end()

        XCTAssertEqual(controller.state, .idle)
        XCTAssertTrue(call.hungUp)
        let delete = try XCTUnwrap(transport.requests.last)
        XCTAssertEqual(delete.httpMethod, "DELETE")
        XCTAssertEqual(delete.url, URL(string: "https://voice.example.com/sessions/s1"))
        XCTAssertEqual(delete.value(forHTTPHeaderField: "Authorization"), "Bearer device-token-1")
        XCTAssertEqual(feedback.shown.suffix(2), [.ending(.user), .idle])
    }

    func testSayingFinEndsTheSessionWithoutAskingTheCompanionAgain() async {
        // "fin" or "c'est bon, merci": the voice model calls end_session and the companion
        // closes the session itself.
        await startLiveSession()

        await call.emit(.sessionClosed)

        XCTAssertEqual(controller.state, .idle)
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST"])
        XCTAssertEqual(feedback.shown.suffix(2), [.ending(.voice), .idle])
    }

    func testALostCallEndsTheSessionAndClosesItOnTheCompanion() async {
        await startLiveSession()

        await call.emit(.lost)

        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(controller.lastFailure, .lost)
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST", "DELETE"])
    }

    func testEndingWhileTheCompanionOpensTheSessionClosesItWhenItsAnswerArrives() async throws {
        // GPT-Live can take 15 s to answer: the user may give up before.
        let transport = transport!, controller = controller!
        transport.responses = [opened, response(204)]
        transport.whileWaiting = { [unowned transport] in
            transport.whileWaiting = nil
            await controller.end()
        }

        await controller.start()

        XCTAssertEqual(controller.state, .idle)
        XCTAssertTrue(call.hungUp)
        XCTAssertNil(call.acceptedAnswer)
        XCTAssertEqual(transport.requests.map(\.httpMethod), ["POST", "DELETE"])
        XCTAssertEqual(transport.requests.last?.url, URL(string: "https://voice.example.com/sessions/s1"))
        XCTAssertFalse(feedback.shown.contains(.live(muted: false)))
    }

    func testEndWithoutASessionClearsALeftoverLiveActivity() async {
        // The app was killed during a session: its Live Activity still shows the microphone,
        // and its End button starts a new app process with no session.
        await controller.end()

        XCTAssertEqual(feedback.shown, [.idle])
        XCTAssertTrue(transport.requests.isEmpty)
    }

    func testForgettingTheCompanionWhileItOpensTheSessionStillClosesIt() async throws {
        // "Oublier" ends the session, then deletes the token before the companion answered.
        let transport = transport!, controller = controller!, store = store!
        transport.responses = [opened, response(204)]
        transport.whileWaiting = { [unowned transport] in
            transport.whileWaiting = nil
            await controller.end()
            store.connection = nil
        }

        await controller.start()

        let delete = try XCTUnwrap(transport.requests.last)
        XCTAssertEqual(delete.httpMethod, "DELETE")
        XCTAssertEqual(delete.url, URL(string: "https://voice.example.com/sessions/s1"))
        XCTAssertEqual(delete.value(forHTTPHeaderField: "Authorization"), "Bearer device-token-1")
    }

    func testEventsFromAnEndedCallAreIgnored() async {
        await startLiveSession()
        await controller.end()
        let oldCall = call
        transport.responses = [opened]
        await controller.start()

        await oldCall.emit(.sessionClosed)

        XCTAssertEqual(controller.state, .connecting)
        XCTAssertFalse(calls[1].hungUp)
    }

    // MARK: Speaker

    func testTheSpeakerButtonSendsTheVoiceToTheSpeakerAndBack() async {
        await startLiveSession()

        controller.toggleSpeaker()

        XCTAssertTrue(controller.speaker)
        XCTAssertTrue(call.speakerOn)
        XCTAssertEqual(feedback.speakerShown, [true])

        controller.toggleSpeaker()

        XCTAssertFalse(controller.speaker)
        XCTAssertFalse(call.speakerOn)
        XCTAssertEqual(feedback.speakerShown, [true, false])
        // Only the output changes: the call and the session go on.
        XCTAssertFalse(call.hungUp)
    }

    func testEachNewSessionStartsWithTheSpeakerOff() async {
        await startLiveSession()
        controller.toggleSpeaker()
        await controller.end()

        transport.responses = [opened]
        await controller.start()
        await calls[1].emit(.sessionStarted)

        XCTAssertFalse(controller.speaker)
        XCTAssertFalse(calls[1].speakerOn)
        XCTAssertEqual(feedback.speakerShown.last, false)
    }

    func testTheSpeakerButtonDoesNothingBeforeTheSessionIsLive() async {
        transport.responses = [opened]
        await controller.start()

        controller.toggleSpeaker()

        XCTAssertFalse(controller.speaker)
        XCTAssertFalse(call.speakerOn)
        XCTAssertEqual(feedback.speakerShown, [])
    }

    func testASpeakerTheCallCannotSetStaysOff() async {
        await startLiveSession()
        call.speakerError = VoiceCallError.failed

        controller.toggleSpeaker()

        XCTAssertFalse(controller.speaker)
        XCTAssertEqual(feedback.speakerShown, [])
    }

    func testWhenIOSMovesTheVoiceOffTheSpeakerTheButtonShowsItOff() async {
        // Plugging in the AirPods while the speaker is on: iOS sends the voice to them.
        await startLiveSession()
        controller.toggleSpeaker()

        await call.leaveSpeaker()

        XCTAssertFalse(controller.speaker)
        XCTAssertEqual(feedback.speakerShown, [true, false])
        XCTAssertFalse(call.hungUp)
    }

    func testARouteChangeNeverTurnsTheSpeakerOn() async {
        // Taking out the AirPods with the speaker off: the voice goes to the earpiece, not
        // to the speaker, so an answer about the code never plays aloud by surprise.
        await startLiveSession()

        await call.emit(.routeChanged)

        XCTAssertFalse(controller.speaker)
        XCTAssertFalse(call.speakerOn)
        XCTAssertEqual(feedback.speakerShown, [])
    }

    func testTheSpeakerButtonWithoutASessionClearsALeftoverLiveActivity() async {
        // The app was killed during a session: its Speaker button starts a new app process
        // with no session, like the End button.
        controller.toggleSpeaker()

        XCTAssertEqual(feedback.shown, [.idle])
        XCTAssertEqual(feedback.speakerShown, [])
    }

    func testARouteChangeReportedBeforeATapDoesNotTurnTheSpeakerButtonOff() async {
        // The route change of AirPods connecting arrives after the user turned the speaker on:
        // the voice is on the speaker, so the button must say so.
        await startLiveSession()
        controller.toggleSpeaker()

        await call.emit(.routeChanged)

        XCTAssertTrue(controller.speaker)
        XCTAssertEqual(feedback.speakerShown, [true])
    }

    // MARK: Voice preview

    func testPreviewSpeakerWorksBeforeAndDuringPlaybackWithoutChangingLiveAudio() async {
        transport.responses = [opened, response(204), response(204)]
        controller.togglePreviewSpeaker()
        XCTAssertTrue(controller.previewSpeaker)
        XCTAssertTrue(calls.isEmpty)
        await controller.startPreview(voice: "marin")
        XCTAssertTrue(call.isPreviewCall)
        XCTAssertTrue(call.speakerOn)
        await call.emit(.previewConnected)
        controller.togglePreviewSpeaker()
        XCTAssertFalse(call.speakerOn)
        controller.togglePreviewSpeaker()
        await call.leaveSpeaker()
        XCTAssertFalse(controller.previewSpeaker)
        controller.togglePreviewSpeaker()
        XCTAssertTrue(call.speakerOn)
        XCTAssertFalse(controller.speaker)
        XCTAssertTrue(feedback.shown.isEmpty)
        await controller.stopPreview()
        XCTAssertFalse(controller.previewSpeaker)
    }

    func testPreviewReportsFailedRouteChangeWithoutStartingAnotherSample() async {
        transport.responses = [opened, response(204), response(204)]
        await controller.startPreview(voice: "")
        await call.emit(.previewConnected)
        call.speakerError = VoiceCallError.failed
        controller.togglePreviewSpeaker()
        XCTAssertFalse(controller.previewSpeaker)
        XCTAssertNotNil(controller.previewError)
        XCTAssertEqual(controller.previewState, .playing)
        XCTAssertEqual(transport.requests.count, 2)
        await controller.stopPreview()
        XCTAssertNil(controller.previewError)
    }

    func testPreviewSpeakerCannotChangeALiveCall() async {
        await startLiveSession()
        controller.togglePreviewSpeaker()
        XCTAssertFalse(controller.previewSpeaker)
        XCTAssertFalse(call.speakerOn)
        await controller.end()
    }

    func testPreviewOnlyPlaysTheDraftOnceConnectedAndKeepsLiveHistorySeparate() async throws {
        transport.responses = [opened, response(204), response(204)]
        await controller.startPreview(voice: "marin")
        XCTAssertTrue(call.isPreviewCall)
        XCTAssertEqual(authenticator.askCount, 1)
        XCTAssertEqual(controller.previewState, .connecting)
        XCTAssertEqual(call.acceptedAnswer, "v=0 answer")
        let request = try XCTUnwrap(transport.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/voice-preview")
        XCTAssertEqual(transport.jsonBody(of: request), ["sdp": "v=0 offer", "voice": "marin"])
        await controller.start()
        await controller.startPreview(voice: "")
        XCTAssertEqual(authenticator.askCount, 1)
        XCTAssertEqual(transport.requests.count, 1)
        await call.emit(.previewConnected)
        await call.emit(.previewConnected)
        await call.emit(.speech(.assistant, stream: .live, delta: "sample", eventID: nil))
        XCTAssertEqual(controller.previewState, .playing)
        XCTAssertEqual(controller.transcript, "")
        XCTAssertTrue(feedback.shown.isEmpty)
        XCTAssertEqual(transport.requests.count, 2)
        XCTAssertEqual(transport.requests.last?.url?.path, "/voice-preview/s1/play")
        XCTAssertNil(transport.requests.last?.httpBody)
        await controller.stopPreview()
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(transport.requests.last?.httpMethod, "DELETE")
        XCTAssertEqual(transport.requests.last?.url?.path, "/voice-preview/s1")
        XCTAssertEqual(controller.previewState, .idle)
        XCTAssertNil(controller.previewError)
    }

    func testPreviewRequiresAuthenticationAndCannotInterruptLiveSession() async {
        authenticator.allows = false
        await controller.startPreview(voice: "")
        XCTAssertTrue(calls.isEmpty)
        XCTAssertTrue(transport.requests.isEmpty)
        XCTAssertEqual(controller.previewState, .idle)
        authenticator.allows = true
        await startLiveSession()
        XCTAssertFalse(call.isPreviewCall)
        await controller.startPreview(voice: "")
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(authenticator.askCount, 2)
        XCTAssertEqual(controller.state, .live(muted: false))
    }

    func testStoppingDuringPreviewOpenClosesLateAnswerWithoutPlaying() async {
        transport.responses = [opened, response(404)]
        transport.whileWaiting = { [unowned self] in
            self.transport.whileWaiting = nil
            await self.controller.stopPreview()
            await self.controller.start()
        }
        await controller.startPreview(voice: "")
        XCTAssertEqual(calls.count, 1)
        XCTAssertTrue(call.hungUp)
        XCTAssertNil(call.acceptedAnswer)
        XCTAssertEqual(transport.requests.map { $0.httpMethod }, ["POST", "DELETE"])
        XCTAssertEqual(controller.previewState, .idle)
    }

    func testPreviewFailureReleasesAudioAndAllowsRetry() async {
        transport.responses = [opened, response(503), response(204), opened, response(204)]
        await controller.startPreview(voice: "")
        await call.emit(.previewConnected)
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(controller.previewState, .idle)
        XCTAssertNotNil(controller.previewError)
        await controller.startPreview(voice: "")
        await call.emit(.lost)
        XCTAssertEqual(controller.previewState, .connecting)
        XCTAssertNil(controller.previewError)
        await calls[1].emit(.lost)
        XCTAssertTrue(calls[1].hungUp)
        XCTAssertNotNil(controller.previewError)
        XCTAssertEqual(transport.requests.last?.httpMethod, "DELETE")
    }

    func testPreviewClosesOnRejectedAnswerAndDoesNotSaveDefaultVoice() async throws {
        controller = makeController(acceptError: VoiceCallError.failed)
        transport.responses = [opened, response(204)]
        await controller.startPreview(voice: "")
        let request = try XCTUnwrap(transport.requests.first)
        XCTAssertEqual(transport.jsonBody(of: request), ["sdp": "v=0 offer", "voice": ""])
        XCTAssertEqual(transport.requests.map { $0.httpMethod }, ["POST", "DELETE"])
        XCTAssertEqual(controller.previewError, SessionFailure.callFailed.message)
        XCTAssertTrue(call.hungUp)
        XCTAssertNil(controller.lastFailure)
        XCTAssertEqual(controller.previewState, .idle)
    }

    func testStoppingDuringPlaybackRequestIgnoresLateAcknowledgment() async {
        transport.responses = [opened, response(204), response(204)]
        await controller.startPreview(voice: "")
        transport.whileWaiting = { [unowned self] in
            self.transport.whileWaiting = nil
            await self.controller.stopPreview()
        }
        await call.emit(.previewConnected)
        XCTAssertEqual(controller.previewState, .idle)
        XCTAssertTrue(call.hungUp)
        XCTAssertNil(controller.previewError)
        XCTAssertEqual(transport.requests.map { $0.httpMethod }, ["POST", "POST", "DELETE"])
    }

    func testPreviewOpenRefusalReleasesAudioWithoutFallbackToLive() async {
        transport.responses = [response(503, json: #"{"error":"preview_unavailable"}"#)]
        await controller.startPreview(voice: "")
        XCTAssertEqual(controller.previewError, SessionFailure.voiceUnavailable.message)
        XCTAssertTrue(call.hungUp)
        XCTAssertEqual(transport.requests.count, 1)
        XCTAssertEqual(controller.previewState, .idle)
    }

    // MARK: Helpers

    private func makeController(
        callStartError: Error? = nil, acceptError: Error? = nil, startsDuringAccept: Bool = false,
        wait: @escaping @MainActor (Duration) async throws -> Void = { _ in throw CancellationError() }
    ) -> VoiceSessionController {
        VoiceSessionController(
            client: CompanionClient(transport: transport, store: store),
            authenticator: authenticator,
            makeCall: { [unowned self] in
                let call = FakeVoiceCall()
                call.startError = callStartError
                call.acceptError = acceptError
                call.startsDuringAccept = startsDuringAccept
                calls.append(call)
                return call
            },
            feedback: feedback,
            timeZone: "Europe/Paris", wait: wait
        )
    }
}

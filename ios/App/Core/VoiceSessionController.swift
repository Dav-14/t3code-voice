import Combine
import Foundation

/// Where a voice conversation is, from the user's point of view (spec #15, "Session state
/// machine"). A replacement call goes through connecting again.
enum SessionState: Equatable {
    case idle
    /// Face ID is on screen.
    case authenticating
    /// The microphone is open and the companion opens the session with the voice engine.
    case connecting
    /// Muted: the microphone sends nothing, and the assistant still speaks.
    case live(muted: Bool)
    case ending(EndReason)

    /// What the screen and the Live Activity say about the session. Nil when no session runs.
    var label: String? {
        switch self {
        case .idle, .authenticating: nil
        case .connecting: "Connexion…"
        case .live(muted: false): "À l'écoute"
        case .live(muted: true): "En sourdine"
        case .ending: "Fin…"
        }
    }

    var isLive: Bool {
        if case .live = self { return true }
        return false
    }
}

enum EndReason: Equatable {
    /// The End button, in the app or on the Live Activity.
    case user
    /// `session.closed` arrived: the companion closed it. Most often the voice model ended it
    /// ("fin", "c'est bon, merci"), but the companion also closes it after a silence, at the
    /// daily budget, when the device is revoked, when `serve` stops, or when a newer session
    /// replaces it. The phone cannot tell these apart: the assistant says why first.
    case voice
    case error(SessionFailure)
}

enum SessionFailure: Equatable {
    case microphoneDenied
    case unauthorized
    case limited
    case voiceUnavailable
    case voiceEngineFailed
    /// Today's sessions cost the companion's daily budget.
    case budgetReached
    case companionUnreachable
    /// The companion answered with a status the app does not expect.
    case companionRefused(status: Int)
    /// WebRTC could not make the offer or apply the answer.
    case callFailed
    /// The connection to the voice engine dropped.
    case lost

    var message: String {
        switch self {
        case .microphoneDenied: "Autorise le micro dans Réglages > T3 Voice."
        case .unauthorized: "Le companion a refusé cet iPhone. Appaire-le de nouveau."
        case .limited: "Trop de requêtes. Réessaie dans un instant."
        case .voiceUnavailable: "La voix est indisponible sur le compagnon. Vérifie la connexion et le quota de Codex."
        case .voiceEngineFailed: "OpenAI n'a pas ouvert la session. Réessaie dans un instant."
        case .budgetReached: "Le budget voix du jour est atteint. Réessaie demain."
        case .companionUnreachable: "Le companion ne répond pas."
        case let .companionRefused(status): "Le companion a répondu une erreur (\(status))."
        case .callFailed: "La connexion audio n'a pas pu s'établir."
        case .lost: "La connexion audio a été coupée."
        }
    }

    init(_ error: Error) {
        switch error {
        case VoiceCallError.microphoneDenied: self = .microphoneDenied
        case VoiceCallError.failed: self = .callFailed
        case CompanionError.unauthorized, CompanionError.notPaired: self = .unauthorized
        case CompanionError.limited: self = .limited
        case CompanionError.voiceUnavailable: self = .voiceUnavailable
        case CompanionError.voiceEngineFailed: self = .voiceEngineFailed
        case CompanionError.budgetReached: self = .budgetReached
        case let CompanionError.unexpected(status): self = .companionRefused(status: status)
        default: self = .companionUnreachable
        }
    }
}

/// Face ID, or the device passcode when Face ID fails.
protocol Authenticator {
    func authenticate() async -> Bool
}

enum VoiceCallError: Error {
    case microphoneDenied
    case failed
}

/// What the voice engine and the audio route report on the call.
enum VoiceCallEvent: Equatable {
    case previewConnected
    /// `session.started` on the data channel: the phone may talk.
    case sessionStarted
    /// `session.closed` on the data channel: the session ended on the voice engine's side.
    case sessionClosed
    /// The audio route changed: a headset came or went, or the speaker was turned on or off.
    case routeChanged
    /// The peer connection or the data channel failed.
    case lost
    /// The AirPods (or another headset) went away: iOS would go on with the phone's own mic.
    case headsetLost
    /// The user pressed the AirPods stem: iOS asks to mute or unmute.
    case headsetMuteChanged(muted: Bool)
    case audioLevels(local: Double, remote: Double)
    case speech(Speaker, stream: TranscriptStream, delta: String, eventID: String?)
    case speechBoundary

    enum Speaker: String { case user = "Vous", assistant = "Assistant" }
    enum TranscriptStream { case live, realtime, codex }

    /// Accept only audio transcripts. Other messages can contain tool arguments.
    static func decode(_ data: Data) -> VoiceCallEvent? {
        guard let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = message["type"] as? String else { return nil }
        switch type {
        case "session.started": return .sessionStarted
        case "session.closed": return .sessionClosed
        case "session.output_transcript.done", "response.output_audio_transcript.done",
             "input_audio_buffer.speech_started":
            return .speechBoundary
        case "input_transcript.added", "output_transcript.added":
            guard let item = message["item"] as? [String: Any],
                  let text = item["text"] as? String, !text.isEmpty else { return nil }
            return .speech(
                type == "input_transcript.added" ? .user : .assistant,
                stream: .codex, delta: text, eventID: item["id"] as? String ?? message["event_id"] as? String
            )
        case "session.input_transcript.delta", "session.output_transcript.delta",
             "conversation.item.input_audio_transcription.delta", "response.output_audio_transcript.delta":
            guard let text = message["delta"] as? String, !text.isEmpty else { return nil }
            return .speech(
                type.contains("input_") ? .user : .assistant,
                stream: type.hasPrefix("session.") ? .live : .realtime,
                delta: text, eventID: message["event_id"] as? String
            )
        default: return nil
        }
    }
}

/// One WebRTC call to the voice engine, with the audio session. A new one for each session.
@MainActor
protocol VoiceCall: AnyObject {
    /// Previews must never open the microphone. Only synthetic silence may leave the phone.
    func start(isPreviewCall: Bool, onEvent: @escaping @MainActor (VoiceCallEvent) async -> Void) async throws -> String
    func accept(answer: String) async throws
    /// Sends the voice to the iPhone speaker, or back to the earpiece or the headset. It
    /// changes only the output: the audio session stays active.
    func setSpeaker(_ on: Bool) throws
    /// Whether the voice goes to the iPhone speaker now.
    var outputIsSpeaker: Bool { get }
    /// Closes the connection and the microphone. Safe to call twice.
    func hangUp()
    /// Sends silence instead of the microphone, or the microphone again.
    func setMuted(_ muted: Bool)
}

/// What the user sees and hears of the session: the Live Activity and the start sound.
@MainActor
protocol SessionFeedback {
    func showSpeaker(_ on: Bool)
    func show(_ state: SessionState)
    /// Once per session, when the user can talk.
    func playStartSound()
}

/// Runs a voice conversation from "Parler" to its end: Face ID, the WebRTC call, and the
/// session on the companion.
@MainActor
final class VoiceSessionController: ObservableObject {
    enum PreviewState { case idle, authenticating, connecting, playing, stopping }

    @Published private(set) var previewState: PreviewState = .idle
    @Published private(set) var previewError: String?
    @Published private(set) var previewSpeaker = false
    private var previewTimeout: Task<Void, Never>?
    private var openingPreview = false

    @Published private(set) var state: SessionState = .idle
    /// Why the last session failed, until the next start.
    @Published private(set) var lastFailure: SessionFailure?
    /// The voice goes to the iPhone speaker. Off at the start of each session: an answer about
    /// the code must not play aloud in a room by surprise (decided by Thomas in #19).
    @Published private(set) var speaker = false
    @Published private(set) var waveform = VoiceWaveform()
    private(set) var audioLevel = 0.0
    @Published private(set) var transcript = ""
    private var remoteLevel = 0.0
    private let transcriptRecovery = TranscriptRecovery()
    private var transcriptStreams: [VoiceCallEvent.Speaker: VoiceCallEvent.TranscriptStream] = [:]
    private var lastSpeaker: VoiceCallEvent.Speaker?
    private var recentEvents: [String] = []
    private var startParagraph = false

    private let client: CompanionClient
    private let authenticator: Authenticator
    private let makeCall: @MainActor () -> VoiceCall
    private let feedback: SessionFeedback
    /// The IANA zone the companion uses for "today".
    private let timeZone: String

    /// The call of the current session, and the session on the companion once it answered.
    private var call: VoiceCall?
    private var session: OpenedSession?
    /// The AirPods went away or were muted while connecting: the session goes live muted.
    private var muteWhenLive = false
    private var monitor: Task<Void, Never>?
    private let wait: @MainActor (Duration) async throws -> Void

    init(
        client: CompanionClient,
        authenticator: Authenticator,
        makeCall: @escaping @MainActor () -> VoiceCall,
        feedback: SessionFeedback,
        timeZone: String,
        wait: @escaping @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.wait = wait
        self.client = client
        self.authenticator = authenticator
        self.makeCall = makeCall
        self.feedback = feedback
        self.timeZone = timeZone
    }

    /// Returns once the call waits for `session.started`, or when the start failed.
    /// Before pairing it does nothing: the app shows the pairing screen.
    func start() async {
        guard state == .idle, previewState == .idle, client.isPaired else { return }
        lastFailure = nil
        resetDisplayedTranscript()
        transcriptRecovery.reset()
        show(.authenticating)
        guard await authenticator.authenticate() else {
            show(.idle)
            return
        }
        show(.connecting)
        muteWhenLive = false
        await connect()
    }

    private func connect(replacing previous: OpenedSession? = nil, deadline: ContinuousClock.Instant? = nil) async {
        let call = makeCall()
        self.call = call
        do {
            let offer = try await call.start(isPreviewCall: false) { [weak self, weak call] event in
                guard let self, let call else { return }
                await self.handle(event, from: call)
            }
            guard isCurrent(call) else { return }
            if let deadline, ContinuousClock().now >= deadline { throw VoiceCallError.failed }
            let session = try await client.openSession(offer: offer, timeZone: timeZone, replacing: previous)
            guard isCurrent(call) else {
                // Ended while the companion opened it: close it there too.
                try? await client.closeSession(session)
                return
            }
            self.session = session
            if let deadline, ContinuousClock().now >= deadline { throw VoiceCallError.failed }
            if muteWhenLive { call.setMuted(true) }
            try await call.accept(answer: session.answer)
            if isCurrent(call), session.serverInstance != nil {
                monitor = Task { [weak self, weak call, wait] in
                    do { try await wait(.seconds(20)) } catch { return }
                    guard let self, let call, self.isCurrent(call), !Task.isCancelled else { return }
                    self.monitor = nil
                    await self.finish(.error(.lost))
                }
            }
        } catch {
            // Once ended, `finish` already closed what it could.
            guard isCurrent(call) else { return }
            await finish(.error(SessionFailure(error)))
        }
    }

    /// WebRTC can survive the companion process. Verify ownership separately, even
    /// when audio is flowing. Old servers advertise no instance and are never probed.
    private func scheduleHeartbeat() {
        monitor?.cancel()
        guard let session, session.serverInstance?.isEmpty == false else { return }
        let deadline = ContinuousClock().now + .seconds(90)
        monitor = Task { [weak self, wait] in
            do { try await wait(.seconds(5)) } catch { return }
            guard let self, !Task.isCancelled, self.session == session else { return }
            await self.checkSession(deadline: deadline)
        }
    }

    /// Probe immediately on a transport close, which also happens during a rollout.
    /// The only reason to reopen is a confirmed server change. Never replay a command.
    func checkSession(ended: EndReason? = nil, deadline: ContinuousClock.Instant = ContinuousClock().now + .seconds(90)) async {
        guard state.isLive, let session, let instance = session.serverInstance, !instance.isEmpty else {
            if let ended { await finish(ended) }
            return
        }
        if ended != nil {
            monitor?.cancel()
            suspendCall()
        }
        for attempt in 1...12 {
            do {
                let status = try await client.sessionStatus(session)
                guard self.session == session, !Task.isCancelled else { return }
                monitor = nil
                if status.serverInstance != instance, !status.active, ContinuousClock().now < deadline {
                    suspendCall()
                    transcriptRecovery.interrupted(session)
                    transcriptStreams.removeAll()
                    recentEvents.removeAll()
                    lastSpeaker = nil
                    self.session = nil
                    await connect(replacing: session, deadline: deadline)
                } else if let ended {
                    await finish(ended, closeActive: status.active)
                } else if !status.active {
                    await finish(.voice)
                } else if !state.isLive {
                    await finish(.error(.lost))
                } else {
                    scheduleHeartbeat()
                }
                return
            } catch {
                guard self.session == session, !Task.isCancelled else { return }
                let failure = SessionFailure(error)
                guard failure == .companionUnreachable, attempt < 12, ContinuousClock().now < deadline else {
                    monitor = nil
                    await finish(.error(failure))
                    return
                }
                // Do not leave an orphaned microphone streaming during a prolonged outage.
                if attempt == 3 { suspendCall() }
                do { try await wait(.seconds(4)) } catch { return }
                guard self.session == session, !Task.isCancelled else { return }
            }
        }
    }

    private func suspendCall() {
        guard case let .live(muted) = state else { return }
        muteWhenLive = muted
        show(.connecting)
        call?.hangUp()
        call = nil
        showSpeaker(false)
        audioLevel = 0
        remoteLevel = 0
        waveform = VoiceWaveform()
    }

    /// The Mute/Unmute button, in the app or on the Live Activity.
    func toggleMute() async {
        guard case let .live(muted) = state else { return }
        await setMuted(!muted)
    }

    /// The End button, in the app or on the Live Activity.
    func end() async {
        if previewState != .idle { await stopPreview() }
        guard state != .idle else {
            // After the app was killed, the End button of its Live Activity starts a new
            // process with no session: clear what the lock screen still shows.
            feedback.show(.idle)
            return
        }
        await finish(.user)
    }

    /// The Speaker button, in the app or on the Live Activity.
    func toggleSpeaker() {
        if state == .idle {
            // Like End: after the app was killed, its Live Activity still shows the microphone.
            feedback.show(.idle)
            return
        }
        guard case .live = state, let call else { return }
        do {
            try call.setSpeaker(!speaker)
        } catch {
            return
        }
        showSpeaker(!speaker)
    }

    func clearTranscript() {
        transcriptRecovery.clear()
        resetDisplayedTranscript()
    }

    private func resetDisplayedTranscript() {
        transcript = ""
        transcriptStreams.removeAll()
        lastSpeaker = nil
        recentEvents.removeAll()
        startParagraph = false
    }

    private func append(
        _ delta: String, speaker: VoiceCallEvent.Speaker, stream: VoiceCallEvent.TranscriptStream, eventID: String?
    ) {
        // Input and output can use different formats. Ignore mirrors independently.
        if let selected = transcriptStreams[speaker], selected != stream { return }
        transcriptStreams[speaker] = stream
        if let eventID, !eventID.isEmpty {
            let key = speaker.rawValue + "/" + eventID
            guard !recentEvents.contains(key) else { return }
            recentEvents.append(key)
            if recentEvents.count > 64 { recentEvents.removeFirst() }
        }
        if session?.transcriptSync == true { transcriptRecovery.append(delta, speaker: speaker) }
        let newTurn = startParagraph || lastSpeaker != speaker
        let separator = transcript.isEmpty ? "" : "\n\n"
        let prefix = newTurn ? "\(separator)\(speaker.rawValue) · " : ""
        transcript += prefix + delta
        lastSpeaker = speaker
        startParagraph = false
    }

    private func updateLevel(local: Double, remote: Double) {
        audioLevel = max(local, remote)
        var next = waveform
        next.append(local: local, remote: remote)
        if waveform != next { waveform = next }
    }

    private func bounded(_ value: Double) -> Double {
        value.isFinite ? min(1, max(0, value)) : 0
    }

    private func handle(_ event: VoiceCallEvent, from call: VoiceCall) async {
        guard call === self.call else { return }
        switch event {
        case .previewConnected: break
        case .sessionStarted:
            guard state == .connecting else { return }
            show(.live(muted: false))
            scheduleHeartbeat()
            transcriptRecovery.retry(using: client)
            feedback.playStartSound()
            if muteWhenLive { await setMuted(true) }
        case let .audioLevels(local, remote):
            guard case let .live(muted) = state else { return }
            remoteLevel = bounded(remote)
            updateLevel(local: muted ? 0 : bounded(local), remote: remoteLevel)
        case let .speech(speaker, stream, delta, eventID):
            guard state.isLive else { return }
            append(delta, speaker: speaker, stream: stream, eventID: eventID)
        case .speechBoundary:
            startParagraph = true
        case .sessionClosed:
            await checkSession(ended: .voice)
        case .routeChanged:
            // The event can arrive after a tap turned the speaker on again, so read the route
            // now. A route change only ever turns the speaker off (spec #15, "Audio").
            if !call.outputIsSpeaker { showSpeaker(false) }
        case .lost:
            await checkSession(ended: .error(.lost))
        case .headsetLost:
            // Muted rather than going on with the phone's own microphone (spec #15, "Audio").
            await setMuted(true)
        case let .headsetMuteChanged(muted):
            await setMuted(muted)
        }
    }

    /// Mutes or unmutes the microphone at once. The companion is told so it counts muted
    /// time as silence; a failed request leaves the microphone as the user asked.
    private func setMuted(_ muted: Bool) async {
        if state == .connecting {
            muteWhenLive = muted
            call?.setMuted(muted)
            return
        }
        guard case let .live(current) = state, current != muted, let call else { return }
        call.setMuted(muted)
        if muted {
            if waveform.speaker == .microphone { waveform = VoiceWaveform() }
            updateLevel(local: 0, remote: remoteLevel)
        }
        show(.live(muted: muted))
        guard let session else { return }
        try? await client.send(muted ? .mute : .unmute, in: session)
    }

    /// Closes the microphone at once, then the session on the companion if it has one.
    /// While the companion is still opening it, `start()` closes it when its answer arrives.
    private func finish(_ reason: EndReason, closeActive: Bool = false) async {
        guard state == .connecting || state.isLive else { return }
        if case let .error(failure) = reason { lastFailure = failure }
        monitor?.cancel()
        monitor = nil
        show(.ending(reason))
        remoteLevel = 0
        audioLevel = 0
        waveform = VoiceWaveform()
        call?.hangUp()
        call = nil
        showSpeaker(false)
        let session = self.session
        self.session = nil
        // The peer can signal closure before the companion has finalized its history.
        if let session { transcriptRecovery.interrupted(session) }
        if let session, reason != .voice || closeActive { try? await client.closeSession(session) }
        transcriptRecovery.retry(using: client)
        show(.idle)
    }

    private func isCurrent(_ call: VoiceCall) -> Bool {
        call === self.call && state == .connecting
    }

    private func showSpeaker(_ on: Bool) {
        guard speaker != on else { return }
        speaker = on
        feedback.showSpeaker(on)
    }

    private func show(_ state: SessionState) {
        self.state = state
        feedback.show(state)
    }
}

// Share the audio reservation with every live entry point, including Siri. Preview
// events never reach the live transcript, microphone controls or Live Activity.
extension VoiceSessionController {
    func togglePreviewSpeaker() {
        guard state == .idle else { return }
        if previewState == .idle {
            previewSpeaker.toggle()
        } else if previewState == .playing, let call {
            do {
                try call.setSpeaker(!previewSpeaker)
                previewSpeaker = call.outputIsSpeaker
                previewError = nil
            } catch {
                previewSpeaker = call.outputIsSpeaker
                previewError = "Impossible de changer la sortie audio. Vérifie tes écouteurs et réessaie."
            }
        }
    }

    func startPreview(voice: String) async {
        guard state == .idle, previewState == .idle, client.isPaired else { return }
        previewError = nil
        previewState = .authenticating
        let authorized = await authenticator.authenticate()
        guard authorized, previewState == .authenticating else {
            previewState = .idle
            return
        }

        previewState = .connecting
        let requestedSpeaker = previewSpeaker
        let call = makeCall()
        self.call = call
        do {
            let offer = try await call.start(isPreviewCall: true) { [weak self, weak call] event in
                guard let self, let call else { return }
                await self.handlePreview(event, from: call)
            }
            guard call === self.call else { return }
            if requestedSpeaker { try call.setSpeaker(true) }
            previewSpeaker = call.outputIsSpeaker
            openingPreview = true
            let opened: OpenedSession
            do {
                opened = try await client.openPreview(offer: offer, voice: voice)
            } catch {
                openingPreview = false
                if previewState == .stopping { previewState = .idle }
                throw error
            }
            openingPreview = false
            guard call === self.call else {
                try? await client.closePreview(opened)
                previewState = .idle
                return
            }
            session = opened
            // A preview offer has no event channel. Bound playback and ICE setup
            // to the companion's lifetime even if this peer never reports a disconnect.
            previewTimeout = Task { [weak self, weak call] in
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                guard let self, let call, call === self.call else { return }
                await self.finishPreview(error: self.previewState == .playing ? nil : .callFailed)
            }
            try await call.accept(answer: opened.answer)
        } catch {
            guard call === self.call else { return }
            await finishPreview(error: SessionFailure(error))
        }
    }

    func stopPreview() async {
        previewSpeaker = false
        previewError = nil
        await finishPreview(error: nil)
    }

    private func handlePreview(_ event: VoiceCallEvent, from call: VoiceCall) async {
        guard call === self.call else { return }
        switch event {
        case .routeChanged:
            previewSpeaker = call.outputIsSpeaker
        case .previewConnected:
            guard previewState == .connecting, let session else { return }
            do {
                try await client.playPreview(session)
                guard call === self.call else { return }
                previewState = .playing
            } catch {
                guard call === self.call else { return }
                await finishPreview(error: SessionFailure(error))
            }
        case .lost, .headsetLost:
            await finishPreview(error: .lost)
        case .sessionClosed:
            await stopPreview()
        default: break
        }
    }

    private func finishPreview(error: SessionFailure?) async {
        guard previewState != .idle, previewState != .stopping else { return }
        let waitingForAuth = previewState == .authenticating
        previewSpeaker = false
        previewState = .stopping
        previewTimeout?.cancel()
        previewTimeout = nil
        call?.hangUp()
        call = nil
        switch error {
        case .companionRefused(status: 404):
            previewError = "Aperçu indisponible ou expiré. Vérifie la version du compagnon."
        case .companionRefused(status: 409):
            previewError = "Termine la conversation en cours pour écouter la voix."
        case .companionRefused(status: 400):
            previewError = "Le compagnon a refusé cet aperçu. Choisis une autre voix."
        default:
            previewError = error?.message
        }
        // Keep the reservation until the pending request can close its late answer.
        guard !waitingForAuth, !openingPreview else { return }
        if let session {
            self.session = nil
            try? await client.closePreview(session)
        }
        previewState = .idle
    }
}

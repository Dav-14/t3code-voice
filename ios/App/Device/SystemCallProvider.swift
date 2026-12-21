#if VOICE_CALLKIT
import AVFoundation
import CallKit
import WebRTC

/// One provider for the process. Only a start requested by the authenticated
/// phone flow can create a call. No incoming calls, phone numbers or recents.
@MainActor
final class SystemCallProvider: NSObject, CXProviderDelegate {
    static let shared = SystemCallProvider()

    private let provider: CXProvider
    private let controller = CXCallController()
    private var current: UUID?
    private var ending: UUID?
    private var pending: CheckedContinuation<Void, Error>?
    private var events: ((VoiceCallEvent) -> Void)?
    private var systemMuted = false
    private var activated = false

    private override init() {
        let config = CXProviderConfiguration()
        config.supportedHandleTypes = [.generic]
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportsVideo = false
        config.includesCallsInRecents = false
        provider = CXProvider(configuration: config)
        super.init()
        provider.setDelegate(self, queue: .main)
    }

    func start(_ id: UUID, events: @escaping (VoiceCallEvent) -> Void) async throws {
        guard current == nil, ending == nil else { throw VoiceCallError.failed }
        current = id
        self.events = events
        systemMuted = false
        let handle = CXHandle(type: .generic, value: "T3 Voice · IA")
        let start = CXStartCallAction(call: id, handle: handle)
        try await withCheckedThrowingContinuation { continuation in
            pending = continuation
            controller.request(CXTransaction(action: start)) { [weak self] error in
                guard error != nil else { return }
                Task { @MainActor in
                    guard let self, self.current == id, self.pending != nil else { return }
                    self.clear()
                }
            }
        }
    }

    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        guard action.callUUID == current, let pending else { return action.fail() }
        do {
            try WebRTCCall.configureAudioSession()
        } catch {
            action.fail()
            clear()
            return
        }
        self.pending = nil
        action.fulfill()
        let update = CXCallUpdate()
        update.localizedCallerName = "T3 Voice · IA"
        update.remoteHandle = action.handle
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false
        provider.reportCall(with: action.callUUID, updated: update)
        provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
        pending.resume()
    }

    func connected(_ id: UUID) {
        guard id == current else { return }
        provider.reportOutgoingCall(with: id, connectedAt: Date())
    }

    func setMuted(_ muted: Bool, for id: UUID) {
        guard current == id, muted != systemMuted else { return }
        let action = CXSetMutedCallAction(call: id, muted: muted)
        controller.request(CXTransaction(action: action)) { _ in }
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        guard action.callUUID == current else { return action.fail() }
        systemMuted = action.isMuted
        events?(.headsetMuteChanged(muted: action.isMuted))
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        if action.callUUID == ending {
            ending = nil
            action.fulfill()
            return
        }
        guard action.callUUID == current else { return action.fail() }
        events?(.systemEnded)
        clear()
        action.fulfill()
    }

    func finish(_ id: UUID, reason: EndReason) {
        guard current == id else { return }
        let starting = pending != nil
        clear()
        if starting { return } // A late start action fails its UUID check.
        switch reason {
        case .voice: provider.reportCall(with: id, endedAt: Date(), reason: .remoteEnded)
        case .error: provider.reportCall(with: id, endedAt: Date(), reason: .failed)
        case .user:
            ending = id
            controller.request(CXTransaction(action: CXEndCallAction(call: id))) { [weak self] error in
                guard error != nil else { return }
                Task { @MainActor in
                    guard let self, self.ending == id else { return }
                    self.ending = nil
                    self.provider.reportCall(with: id, endedAt: Date(), reason: .failed)
                }
            }
        }
    }

    func providerDidReset(_ provider: CXProvider) {
        ending = nil
        events?(.lost)
        clear()
        deactivate(AVAudioSession.sharedInstance())
    }

    func provider(_ provider: CXProvider, timedOutPerforming action: CXAction) {
        guard let action = action as? CXCallAction else { return }
        if action.callUUID == ending {
            ending = nil
            provider.reportCall(with: action.callUUID, endedAt: Date(), reason: .failed)
            return
        }
        guard current == action.callUUID else { return }
        events?(.lost)
        finish(action.callUUID, reason: .error(.callFailed))
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        guard current != nil, !activated else { return }
        activated = true
        let audio = RTCAudioSession.sharedInstance()
        audio.audioSessionDidActivate(audioSession)
        audio.isAudioEnabled = true
    }

    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        deactivate(audioSession)
    }

    private func deactivate(_ audioSession: AVAudioSession) {
        guard activated else { return }
        activated = false
        let audio = RTCAudioSession.sharedInstance()
        audio.isAudioEnabled = false
        audio.audioSessionDidDeactivate(audioSession)
    }

    private func clear() {
        current = nil
        events = nil
        let continuation = pending
        pending = nil
        continuation?.resume(throwing: VoiceCallError.failed)
        RTCAudioSession.sharedInstance().isAudioEnabled = false
    }
}
#endif

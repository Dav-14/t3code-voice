import Foundation

/// A bounded in-memory copy of speech only. Group by speaker like the companion,
/// independently of the extra paragraph breaks in the live transcript.
@MainActor
final class TranscriptRecovery {
    private struct Snapshot {
        let session: OpenedSession
        let text: String
        var attempts = 0
    }

    private var text = ""
    private var lastSpeaker: VoiceCallEvent.Speaker?
    private var discarded = false
    private var pending: [Snapshot] = []
    private var upload: Task<Void, Never>?

    func append(_ delta: String, speaker: VoiceCallEvent.Speaker) {
        guard !discarded, !delta.isEmpty else { return }
        let prefix = lastSpeaker == speaker ? "" : (text.isEmpty ? "" : "\n\n") + speaker.rawValue + " · "
        guard text.utf16.count + prefix.utf16.count + delta.utf16.count <= 32_768 else {
            // A partial copy cannot establish that the phone has a longer transcript.
            text = ""
            discarded = true
            return
        }
        text += prefix + delta
        lastSpeaker = speaker
    }

    func interrupted(_ session: OpenedSession) {
        if session.transcriptSync == true, !text.isEmpty {
            pending.append(Snapshot(session: session, text: text))
            if pending.count > 2 { pending.removeFirst() }
        }
        reset()
    }

    func reset() {
        text = ""
        lastSpeaker = nil
        discarded = false
    }

    func clear() {
        upload?.cancel()
        upload = nil
        pending.removeAll()
        reset()
        discarded = true
    }

    // Retry a transient failure at the next call boundary. Never hold up audio.
    @discardableResult
    func retry(using client: CompanionClient) -> Task<Void, Never>? {
        if let upload { return upload }
        guard !pending.isEmpty else { return nil }
        let task = Task { @MainActor in
            guard !Task.isCancelled else { return }
            var retryLater: [Snapshot] = []
            while !pending.isEmpty {
                var snapshot = pending.removeFirst()
                let finished = await client.syncTranscript(snapshot.text, for: snapshot.session)
                guard !Task.isCancelled else { return }
                if !finished, snapshot.attempts == 0 {
                    snapshot.attempts += 1
                    retryLater.append(snapshot)
                    if retryLater.count > 2 { retryLater.removeFirst() }
                }
            }
            pending = retryLater
            upload = nil
        }
        upload = task
        return task
    }
}

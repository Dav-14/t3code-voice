import XCTest
@testable import T3Voice

@MainActor
final class TranscriptRecoveryTests: XCTestCase {
    private let paired = CompanionConnection(
        companionURL: URL(string: "https://voice.example.com/companion")!, token: "original"
    )

    func testControllerSendsOnlyDeduplicatedAudioFromTheTerminatedCall() async throws {
        let transport = FakeTransport()
        let call = FakeVoiceCall()
        let controller = VoiceSessionController(
            client: CompanionClient(transport: transport, store: InMemoryConnectionStore(paired)),
            authenticator: FakeAuthenticator(), makeCall: { call }, feedback: FakeFeedback(), timeZone: "UTC"
        )
        transport.responses = [
            response(201, json: #"{"sessionId":"s1","sdp":"answer","transcriptSync":true}"#),
            response(204), response(204)
        ]
        await controller.start()
        await call.emit(.sessionStarted)
        await call.emit(.speech(.user, stream: .live, delta: "Bonjour.", eventID: "u"))
        await call.emit(.speech(.user, stream: .live, delta: "Bonjour.", eventID: "u"))
        await call.emit(.speech(.user, stream: .codex, delta: "Mirror", eventID: "other"))
        await call.emit(.speech(.assistant, stream: .codex, delta: "Salut.", eventID: "a"))
        let uploaded = expectation(description: "Sync submitted")
        transport.whileWaiting = { [weak transport] in
            if transport?.requests.last?.url?.lastPathComponent == "sync" { uploaded.fulfill() }
        }
        await controller.end()
        await fulfillment(of: [uploaded], timeout: 3)
        let request = try XCTUnwrap(transport.requests.last)
        XCTAssertEqual(request.url?.path, "/companion/transcripts/s1/sync")
        XCTAssertEqual(transport.jsonBody(of: request), ["text": "Vous · Bonjour.\n\nAssistant · Salut."])
    }

    func testRecoveryReplaysOnlyTheFailedSessionWithItsOwnTextAndRotatedToken() async throws {
        let transport = FakeTransport()
        let store = InMemoryConnectionStore(paired)
        let client = CompanionClient(transport: transport, store: store)
        transport.responses = [
            response(201, json: #"{"sessionId":"old","sdp":"answer","transcriptSync":true}"#),
            response(503, headers: ["t3voice-token": "rotated"]), response(204), response(204)
        ]
        let first = try await client.openSession(offer: "offer", timeZone: "UTC")
        let recovery = TranscriptRecovery()
        recovery.append("Bon", speaker: .user)
        recovery.append("jour.", speaker: .user)
        recovery.append("Salut.", speaker: .assistant)
        recovery.interrupted(first)
        await recovery.retry(using: client)?.value
        recovery.append("Nouvel appel", speaker: .assistant)
        await recovery.retry(using: client)?.value
        XCTAssertNil(recovery.retry(using: client))
        let second = OpenedSession(id: "new", answer: "answer", connection: paired, transcriptSync: true)
        recovery.interrupted(second)
        await recovery.retry(using: client)?.value
        XCTAssertEqual(transport.requests.map { $0.url?.path }, [
            "/companion/sessions", "/companion/transcripts/old/sync",
            "/companion/transcripts/old/sync", "/companion/transcripts/new/sync"
        ])
        for request in transport.requests.dropFirst().prefix(2) {
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(transport.jsonBody(of: request), ["text": "Vous · Bonjour.\n\nAssistant · Salut."])
        }
        let last = try XCTUnwrap(transport.requests.last)
        XCTAssertEqual(last.value(forHTTPHeaderField: "Authorization"), "Bearer rotated")
        XCTAssertEqual(transport.jsonBody(of: last), ["text": "Assistant · Nouvel appel"])
    }

    func testNoUploadAfterErasureChangedPairingOrWithoutServerOptIn() async {
        let transport = FakeTransport()
        let store = InMemoryConnectionStore(paired)
        let client = CompanionClient(transport: transport, store: store)
        let recovery = TranscriptRecovery()
        let session = OpenedSession(id: "s1", answer: "answer", connection: paired, transcriptSync: true)
        recovery.append("Local", speaker: .user)
        recovery.interrupted(OpenedSession(id: "old", answer: "answer", connection: paired))
        recovery.append(String(repeating: "🙂", count: 16_384), speaker: .user)
        recovery.append("suffix", speaker: .assistant)
        recovery.interrupted(session)
        XCTAssertNil(recovery.retry(using: client))
        recovery.append("Local", speaker: .user)
        recovery.interrupted(session)
        recovery.clear()
        XCTAssertNil(recovery.retry(using: client))
        recovery.reset()
        recovery.append("Pairing changed", speaker: .user)
        recovery.interrupted(session)
        store.connection?.token = "unrelated"
        await recovery.retry(using: client)?.value
        XCTAssertTrue(transport.requests.isEmpty)
    }

    func testConflictsAndDeletedTranscriptsAreNeverRetriedAndTransientFailuresRetryOnce() async {
        for status in [404, 409, 503] {
            let transport = FakeTransport()
            transport.responses = [response(status), response(status)]
            let client = CompanionClient(transport: transport, store: InMemoryConnectionStore(paired))
            let recovery = TranscriptRecovery()
            recovery.append("Test", speaker: .assistant)
            recovery.interrupted(OpenedSession(id: "s1", answer: "answer", connection: paired, transcriptSync: true))
            await recovery.retry(using: client)?.value
            await recovery.retry(using: client)?.value
            XCTAssertNil(recovery.retry(using: client))
            XCTAssertEqual(transport.requests.count, status == 503 ? 2 : 1)
        }
    }
}

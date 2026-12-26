import XCTest
@testable import T3Voice

@MainActor
final class TranscriptTests: XCTestCase {
    private let transport = FakeTransport()
    private let paired = CompanionConnection(
        companionURL: URL(string: "https://voice.example.com/companion")!,
        token: "device-token-1"
    )
    private let list = #"{"transcripts":[{"id":"s_1","startedAt":"2026-12-25T10:00:00.000Z","truncated":true}]}"#

    private func history() -> TranscriptHistory {
        AppModel(store: InMemoryConnectionStore(paired), transport: transport, modelName: "iPhone")
            .makeTranscriptHistory()
    }

    func testInterruptedCallIsMarkedEvenWhenWithinLengthLimit() throws {
        let data = Data(#"{"id":"s_2","startedAt":"2026-12-25T10:00:00.000Z","truncated":false,"status":"incomplete"}"#.utf8)
        let entry = try JSONDecoder().decode(TranscriptEntry.self, from: data)
        XCTAssertTrue(entry.incomplete)
        XCTAssertFalse(entry.truncated)
    }

    func testListLoadsTextOnlyOnDemandAndDeletionUsesTheRotatedToken() async throws {
        let history = history()
        transport.responses = [
            response(200, json: list, headers: ["t3voice-token": "device-token-2"]),
            response(200, json: #"{"id":"s_1","startedAt":"2026-12-25T10:00:00.000Z","truncated":true,"text":"Terminé."}"#),
            response(204),
        ]

        await history.load()
        let entry = try XCTUnwrap(history.entries?.first)
        XCTAssertTrue(entry.truncated)
        XCTAssertFalse(entry.incomplete)
        XCTAssertNotNil(entry.date)
        XCTAssertEqual(transport.requests.count, 1)
        let detail = try await history.detail(for: entry)
        XCTAssertEqual(detail.text, "Terminé.")
        XCTAssertFalse(detail.canExport)
        let result = await history.prepareExport(detail)
        XCTAssertEqual(result, .unavailable)
        XCTAssertEqual(transport.requests.count, 2)
        try await history.delete(entry)
        XCTAssertEqual(history.entries?.count, 0)
        XCTAssertEqual(transport.requests.map { $0.httpMethod }, ["GET", "GET", "DELETE"])
        XCTAssertEqual(transport.requests.map { $0.url?.path }, [
            "/companion/transcripts", "/companion/transcripts/s_1", "/companion/transcripts/s_1",
        ])
        XCTAssertEqual(transport.requests.last?.value(forHTTPHeaderField: "Authorization"), "Bearer device-token-2")
    }

    func testExportUsesOnlyTheReviewedIDAndRotatedTokenAndCanRetry() async throws {
        let history = history()
        transport.responses = [
            response(200, json: list),
            response(200, json: #"{"id":"s_1","text":"Terminé.","exportAvailable":true}"#,
                     headers: ["t3voice-token": "next"]),
            response(503), response(204), response(204),
        ]
        await history.load()
        let entry = try XCTUnwrap(history.entries?.first)
        let detail = try await history.detail(for: entry)
        XCTAssertTrue(detail.canExport)
        let unavailable = await history.prepareExport(detail)
        XCTAssertEqual(unavailable, .unavailable)
        let retried = await history.prepareExport(detail)
        XCTAssertEqual(retried, .prepared)
        let replay = await history.prepareExport(detail)
        XCTAssertEqual(replay, .prepared)
        XCTAssertEqual(transport.requests.count, 5)
        for request in transport.requests.dropFirst(2) {
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.path, "/companion/transcripts/s_1/export")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer next")
            XCTAssertNil(request.httpBody)
        }
    }

    func testExportReportsConflictExpiryAndRevocationWithoutClaimingSuccess() async throws {
        let history = history()
        transport.responses = [
            response(200, json: list),
            response(200, json: #"{"id":"s_1","text":"Bonjour.","exportAvailable":true}"#),
            response(409), response(404), response(401), response(500),
        ]
        await history.load()
        let entry = try XCTUnwrap(history.entries?.first)
        let detail = try await history.detail(for: entry)
        for expected in [TranscriptExport.conflict, .expired, .unauthorized, .failed] {
            let result = await history.prepareExport(detail)
            XCTAssertEqual(result, expected)
        }
    }

    func testFailedDeleteKeepsTheEntryAndAnExpiredEntryCanBeRemoved() async throws {
        let history = history()
        transport.responses = [response(200, json: list), response(503), response(404)]
        await history.load()
        let entry = try XCTUnwrap(history.entries?.first)
        do {
            try await history.delete(entry)
            XCTFail("The companion refused the deletion")
        } catch {
            XCTAssertEqual(error as? CompanionError, .unreachable)
        }
        XCTAssertEqual(history.entries?.count, 1)
        try await history.delete(entry)
        XCTAssertEqual(history.entries?.count, 0)
    }

    func testMissingHistoryRouteShowsAnErrorAndAllowsRetry() async {
        let history = history()
        transport.responses = [response(404), response(200, json: #"{"transcripts":[]}"#)]
        await history.load()
        XCTAssertNotNil(history.errorMessage)
        XCTAssertNil(history.entries)
        await history.load()
        XCTAssertNil(history.errorMessage)
        XCTAssertEqual(history.entries?.count, 0)
    }
}

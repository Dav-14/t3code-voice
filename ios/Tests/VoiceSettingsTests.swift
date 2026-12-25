import XCTest
@testable import T3Voice

@MainActor
final class VoiceSettingsTests: XCTestCase {
    private let paired = CompanionConnection(companionURL: URL(string: "https://voice.example.com")!, token: "phone")
    private let settings = #"""
    {
      "settings":{"verbosity":"minimal","instructions":"Bref.","codexModel":"terra","codexReasoningEffort":"low","codexVoice":""},
      "defaults":{"verbosity":"minimal","instructions":"Écoute.","codexModel":"terra","codexReasoningEffort":"low","codexVoice":""},
      "models":[{"model":"other","efforts":["medium","high"]}],
      "voices":["sample"]
    }
    """#

    func testSaveSendsAllChoicesWithRotatedToken() async throws {
        let transport = FakeTransport()
        transport.responses = [response(200, json: settings, headers: ["t3voice-token": "next"]), response(204)]
        let model = VoiceSettingsModel(client: CompanionClient(transport: transport, store: InMemoryConnectionStore(paired)))
        await model.load()
        XCTAssertEqual(model.response?.voices, ["sample"])
        model.selectModel("other")
        XCTAssertEqual(model.draft.codexReasoningEffort, "medium")
        model.draft.codexReasoningEffort = "high"
        model.draft.codexVoice = "sample"
        model.draft.assistantName = "A" + String(repeating: "b", count: 32)
        XCTAssertFalse(model.canSave)
        model.draft.assistantName = "Écho"
        model.draft.instructions = "Une phrase."
        let saved = await model.save()
        XCTAssertTrue(saved)
        XCTAssertFalse(model.hasChanges)
        let request = try XCTUnwrap(transport.requests.last)
        XCTAssertEqual(request.httpMethod, "PUT")
        XCTAssertEqual(request.url?.path, "/voice-settings")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer next")
        XCTAssertEqual(transport.jsonBody(of: request), [
            "assistantName":"Écho", "verbosity":"minimal", "instructions":"Une phrase.", "codexVoice":"sample",
            "codexModel":"other", "codexReasoningEffort":"high"
        ])
        model.reset()
        XCTAssertEqual(model.draft.instructions, "Écoute.")
        XCTAssertEqual(model.draft.codexVoice, "")
        XCTAssertTrue(model.canSave)
        XCTAssertEqual(transport.requests.count, 2)
    }

    func testFailedSaveKeepsDraftAndRejectsOversizeInstructions() async {
        let transport = FakeTransport()
        transport.responses = [response(200, json: settings), response(400)]
        let model = VoiceSettingsModel(client: CompanionClient(transport: transport, store: InMemoryConnectionStore(paired)))
        await model.load()
        model.draft.instructions = String(repeating: "🙂", count: 601)
        XCTAssertFalse(model.canSave)
        model.draft.instructions = "Encore."
        let saved = await model.save()
        XCTAssertFalse(saved)
        XCTAssertEqual(model.draft.instructions, "Encore.")
        XCTAssertTrue(model.canSave)
        XCTAssertNotNil(model.errorMessage)
    }
}

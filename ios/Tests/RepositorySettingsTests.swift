import XCTest
@testable import T3Voice

@MainActor
final class RepositorySettingsTests: XCTestCase {
    private let transport = FakeTransport()
    private let catalog = #"""
    {"skills":"","brain":"","availableSkills":["org/skills"],"availableBrains":["org/brain"]}
    """#

    private func makeModel() -> RepositorySettingsModel {
        let connection = CompanionConnection(companionURL: URL(string: "https://voice.example.com")!, token: "phone")
        let client = CompanionClient(transport: transport, store: InMemoryConnectionStore(connection))
        return VoiceSettingsModel(client: client).makeRepositorySettingsModel()
    }

    func testNoDefaultsAndSavingOnlyOneRolePreservesTheOther() async throws {
        transport.responses = [
            response(200, json: catalog, headers: ["t3voice-token": "next"]),
            response(204), response(204), response(204)
        ]
        let model = makeModel()
        await model.load()
        let get = try XCTUnwrap(transport.requests.first)
        XCTAssertEqual(get.httpMethod, "GET")
        XCTAssertEqual(get.url?.path, "/repositories")
        XCTAssertEqual(model.draft.skills, "")
        XCTAssertEqual(model.draft.brain, "")
        XCTAssertFalse(model.canSave)
        model.draft.skills = "org/skills"
        let saved = await model.save()
        XCTAssertTrue(saved)
        XCTAssertFalse(model.hasChanges)
        let put = try XCTUnwrap(transport.requests.last)
        XCTAssertEqual(put.httpMethod, "PUT")
        XCTAssertEqual(put.url?.path, "/repositories")
        XCTAssertEqual(put.value(forHTTPHeaderField: "Authorization"), "Bearer next")
        XCTAssertEqual(transport.jsonBody(of: put), ["skills": "org/skills", "brain": ""])
        model.draft.brain = "org/brain"
        _ = await model.save()
        XCTAssertEqual(transport.jsonBody(of: transport.requests[2]), ["skills": "org/skills", "brain": "org/brain"])
        model.draft.skills = ""
        _ = await model.save()
        XCTAssertEqual(transport.jsonBody(of: transport.requests[3]), ["skills": "", "brain": "org/brain"])
    }

    func testUnapprovedAndCrossRoleSelectionsNeverLeaveThePhone() async {
        transport.responses = [response(200, json: catalog)]
        let model = makeModel()
        await model.load()
        model.draft.skills = "org/brain"
        XCTAssertFalse(model.canSave)
        model.draft.skills = ""
        model.draft.brain = "org/other"
        let saved = await model.save()
        XCTAssertFalse(saved)
        XCTAssertEqual(transport.requests.count, 1)
    }

    func testStaleChoiceNeedsExplicitRemovalEvenWithEmptyCatalog() async {
        let stale = #"{"skills":"","brain":"org/removed","availableSkills":[],"availableBrains":[]}"#
        transport.responses = [response(200, json: stale), response(204)]
        let model = makeModel()
        await model.load()
        XCTAssertEqual(model.draft.brain, "org/removed")
        XCTAssertFalse(model.canSave)
        model.draft.brain = ""
        XCTAssertTrue(model.canSave)
        let saved = await model.save()
        XCTAssertTrue(saved)
        XCTAssertFalse(model.hasChanges)
    }

    func testRejectedChoiceKeepsDraftUntilExplicitReload() async {
        transport.responses = [response(200, json: catalog), response(400), response(200, json: catalog)]
        let model = makeModel()
        await model.load()
        model.draft.brain = "org/brain"
        let saved = await model.save()
        XCTAssertFalse(saved)
        XCTAssertEqual(model.draft.brain, "org/brain")
        XCTAssertNotNil(model.errorMessage)
        await model.load()
        XCTAssertEqual(model.draft.brain, "")
        XCTAssertNil(model.errorMessage)
    }

    func testUnavailableAndOlderCompanionsDoNotOfferWrites() async {
        transport.responses = [response(404), response(503), response(200, json: catalog)]
        let model = makeModel()
        await model.load()
        XCTAssertTrue(model.errorMessage?.contains("Mets à jour") == true)
        XCTAssertFalse(model.canSave)
        await model.load()
        XCTAssertNotNil(model.errorMessage)
        XCTAssertNil(model.response)
        await model.load()
        XCTAssertNil(model.errorMessage)
        XCTAssertNotNil(model.response)
        XCTAssertEqual(transport.requests.map { $0.httpMethod }, ["GET", "GET", "GET"])
    }
}

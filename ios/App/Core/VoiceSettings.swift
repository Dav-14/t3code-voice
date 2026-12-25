import Combine
import Foundation

struct VoiceSettings: Codable, Equatable {
    enum Verbosity: String, Codable {
        case minimal, concise, detailed
    }

    var verbosity: Verbosity
    var instructions: String
    var codexVoice: String = ""
    var codexModel: String
    var codexReasoningEffort: String

    // The companion checks JavaScript string length, which counts UTF-16 code units.
    static let instructionLimit = 1200
    var isValid: Bool { instructions.utf16.count <= Self.instructionLimit }
}

struct VoiceModel: Decodable, Equatable {
    let model: String
    let efforts: [String]
}

struct VoiceSettingsResponse: Decodable, Equatable {
    let settings: VoiceSettings
    let defaults: VoiceSettings
    let models: [VoiceModel]
    let voices: [String]
}

@MainActor
final class VoiceSettingsModel: ObservableObject {
    @Published private(set) var response: VoiceSettingsResponse?
    @Published var draft = VoiceSettings(
        verbosity: .minimal, instructions: "", codexModel: "", codexReasoningEffort: ""
    )
    @Published private(set) var isSaving = false
    @Published private(set) var errorMessage: String?

    private let client: CompanionClient
    private var isLoading = false

    init(client: CompanionClient) {
        self.client = client
    }

    func makeRepositorySettingsModel() -> RepositorySettingsModel {
        RepositorySettingsModel(client: client)
    }

    var hasChanges: Bool {
        guard let response else { return false }
        return draft != response.settings
    }

    var canSave: Bool { hasChanges && draft.isValid && !isSaving }

    var availableModels: [VoiceModel] {
        response?.models.filter { !$0.efforts.isEmpty } ?? []
    }

    var availableEfforts: [String] {
        availableModels.first { $0.model == draft.codexModel }?.efforts ?? []
    }

    func selectModel(_ model: String) {
        guard !isSaving,
              let selected = availableModels.first(where: { $0.model == model }),
              let firstEffort = selected.efforts.first else { return }
        draft.codexModel = model
        if !selected.efforts.contains(draft.codexReasoningEffort) {
            draft.codexReasoningEffort = firstEffort
        }
    }

    func load() async {
        guard response == nil, !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        errorMessage = nil
        do {
            let result = try await client.voiceSettings()
            draft = result.settings
            response = result
        } catch {
            errorMessage = message(for: error)
        }
    }

    func reset() {
        guard let response, !isSaving else { return }
        draft = response.defaults
        errorMessage = nil
    }

    func save() async -> Bool {
        guard let response, canSave else { return false }
        let settings = draft
        isSaving = true
        defer { isSaving = false }
        errorMessage = nil
        do {
            try await client.saveVoiceSettings(settings)
            self.response = VoiceSettingsResponse(settings: settings, defaults: response.defaults, models: response.models, voices: response.voices)
            return true
        } catch {
            errorMessage = message(for: error)
            return false
        }
    }

    private func message(for error: Error) -> String {
        switch error as? CompanionError {
        case .unexpected(status: 404)?:
            "Mets à jour le compagnon T3 Voice pour accéder aux réglages vocaux."
        case .unexpected(status: 400)?:
            "Le compagnon a refusé les réglages. Vérifie la voix, les instructions, le modèle et l’effort."
        case .unauthorized?, .notPaired?:
            "Cet iPhone doit être à nouveau appairé au compagnon."
        case .limited?:
            "Trop de requêtes. Réessaie dans un instant."
        default:
            "Vérifie ta connexion au compagnon et réessaie."
        }
    }
}

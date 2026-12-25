import Combine
import Foundation

struct RepositorySelection: Encodable, Equatable {
    var skills = ""
    var brain = ""
}

struct RepositorySettingsResponse: Decodable {
    let skills: String
    let brain: String
    let availableSkills: [String]
    let availableBrains: [String]

    var selection: RepositorySelection { RepositorySelection(skills: skills, brain: brain) }
}

@MainActor
final class RepositorySettingsModel: ObservableObject {
    @Published private(set) var response: RepositorySettingsResponse?
    @Published var draft = RepositorySelection()
    @Published private(set) var isBusy = false
    @Published private(set) var errorMessage: String?

    private let client: CompanionClient

    init(client: CompanionClient) {
        self.client = client
    }

    var hasChanges: Bool {
        guard let response else { return false }
        return draft != response.selection
    }

    var canSave: Bool {
        guard let response, !isBusy, hasChanges else { return false }
        return (draft.skills.isEmpty || response.availableSkills.contains(draft.skills))
            && (draft.brain.isEmpty || response.availableBrains.contains(draft.brain))
    }

    func load() async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        errorMessage = nil
        do {
            let result = try await client.repositories()
            draft = result.selection
            response = result
        } catch {
            errorMessage = message(for: error)
        }
    }

    func save() async -> Bool {
        guard let response, canSave else { return false }
        isBusy = true
        defer { isBusy = false }
        errorMessage = nil
        let selection = draft
        do {
            try await client.saveRepositories(selection)
            self.response = RepositorySettingsResponse(
                skills: selection.skills, brain: selection.brain,
                availableSkills: response.availableSkills, availableBrains: response.availableBrains
            )
            return true
        } catch {
            errorMessage = message(for: error)
            return false
        }
    }

    private func message(for error: Error) -> String {
        switch error as? CompanionError {
        case .unexpected(status: 404)?:
            "Mets à jour le compagnon T3 Voice pour choisir les dépôts GitHub."
        case .unexpected(status: 400)?:
            "Un dépôt n’est plus autorisé. Recharge les choix enregistrés et sélectionne un dépôt disponible."
        case .unauthorized?, .notPaired?:
            "Appaire de nouveau cet iPhone au compagnon."
        case .limited?:
            "Trop de requêtes. Réessaie dans un instant."
        default:
            "Vérifie la connexion et la configuration des dépôts sur le compagnon, puis réessaie."
        }
    }
}

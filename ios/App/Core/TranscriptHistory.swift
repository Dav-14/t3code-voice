import Combine
import Foundation

struct TranscriptEntry: Decodable, Identifiable {
    let id: String
    let startedAt: String
    let truncated: Bool
    let status: String?

    var incomplete: Bool { status == "incomplete" }

    var date: Date? {
        try? Date(startedAt, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }
}

enum TranscriptExport: Equatable {
    case prepared, unavailable, conflict, expired, unauthorized, failed

    var message: String {
        switch self {
        case .prepared: "Archive privée prête. Aucune connaissance n’a été validée automatiquement."
        case .unavailable: "Export indisponible. Vérifie la configuration du compagnon avant de réessayer."
        case .conflict: "Une autre version existe déjà. Vérifie la copie sur le compagnon. Aucun remplacement effectué."
        case .expired: "Cette transcription a expiré ou a été supprimée."
        case .unauthorized: "Appaire à nouveau cet iPhone au compagnon."
        case .failed: "Export non confirmé. Vérifie la connexion et réessaie."
        }
    }

    var canRetry: Bool { self == .unavailable || self == .failed }
}

/// One history sheet. The list only holds dates and IDs, never the text of the conversations.
@MainActor
final class TranscriptHistory: ObservableObject {
    @Published private(set) var entries: [TranscriptEntry]?
    @Published private(set) var errorMessage: String?
    private let client: CompanionClient

    init(client: CompanionClient) {
        self.client = client
    }

    func load() async {
        errorMessage = nil
        do {
            entries = try await client.transcripts()
        } catch {
            switch error as? CompanionError {
            case .unexpected(status: 404)?:
                errorMessage = "Mets à jour le compagnon pour accéder à l’historique vocal."
            case .unauthorized?, .notPaired?:
                errorMessage = "Appaire à nouveau cet iPhone au compagnon."
            default:
                errorMessage = "Vérifie ta connexion au compagnon et réessaie."
            }
        }
    }

    func detail(for entry: TranscriptEntry) async throws -> TranscriptText {
        try await client.transcript(id: entry.id)
    }

    func prepareExport(_ detail: TranscriptText) async -> TranscriptExport {
        guard detail.canExport else { return .unavailable }
        do {
            try await client.exportTranscript(id: detail.id)
            return .prepared
        } catch {
            switch error as? CompanionError {
            case .unexpected(status: 409)?: return .conflict
            case .unexpected(status: 404)?: return .expired
            case .unauthorized?, .notPaired?: return .unauthorized
            case .unreachable?: return .unavailable
            default: return .failed
            }
        }
    }

    func delete(_ entry: TranscriptEntry) async throws {
        try await client.deleteTranscript(id: entry.id)
        entries?.removeAll { $0.id == entry.id }
    }
}

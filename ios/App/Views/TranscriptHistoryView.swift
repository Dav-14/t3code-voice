import SwiftUI

struct TranscriptHistoryView: View {
    @Environment(\.dismiss) private var dismiss
    @StateObject private var history: TranscriptHistory

    init(history: TranscriptHistory) {
        _history = StateObject(wrappedValue: history)
    }

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("Historique vocal")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Fermer") { dismiss() }
                    }
                }
        }
        .task { await history.load() }
    }

    @ViewBuilder
    private var content: some View {
        if let entries = history.entries {
            if entries.isEmpty {
                ContentUnavailableView(
                    "Aucune transcription", systemImage: "text.bubble",
                    description: Text("Les transcriptions enregistrées par le compagnon apparaissent ici après la conversation.")
                )
            } else {
                List {
                    Section {
                        ForEach(entries) { entry in
                            NavigationLink {
                                TranscriptDetail(history: history, entry: entry)
                            } label: {
                                Label {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(entry.title)
                                        if entry.incomplete {
                                            Text("Incomplet").font(.caption).foregroundStyle(.orange)
                                        }
                                        if entry.truncated {
                                            Text("Transcription partielle").font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                } icon: {
                                    Image(systemName: "waveform")
                                }
                            }
                        }
                    } footer: {
                        Text("Le compagnon conserve les transcriptions pendant 30 jours maximum. Les 100 dernières conversations enregistrées sont affichées ici. Les archives privées du Brain sont conservées séparément.")
                    }
                }
            }
        } else if let error = history.errorMessage {
            ContentUnavailableView {
                Label("Historique indisponible", systemImage: "exclamationmark.triangle")
            } description: {
                Text(error)
            } actions: {
                Button("Réessayer") { Task { await history.load() } }
            }
        } else {
            ProgressView("Chargement…")
        }
    }
}

private extension TranscriptEntry {
    var title: String {
        date?.formatted(date: .abbreviated, time: .shortened) ?? startedAt
    }
}

private struct TranscriptDetail: View {
    @Environment(\.dismiss) private var dismiss
    let history: TranscriptHistory
    let entry: TranscriptEntry
    @State private var detail: TranscriptText?
    @State private var confirmExport = false
    @State private var exporting = false
    @State private var exportResult: TranscriptExport?
    @State private var loadError: String?
    @State private var confirmDelete = false
    @State private var deleting = false
    @State private var deleteFailed = false

    var body: some View {
        content
            .navigationTitle(entry.title)
            .navigationBarTitleDisplayMode(.inline)
            .task { await load() }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Supprimer", systemImage: "trash", role: .destructive) { confirmDelete = true }
                        .disabled(deleting || exporting)
                        .confirmationDialog(
                            "Supprimer cette transcription du compagnon ?",
                            isPresented: $confirmDelete,
                            titleVisibility: .visible
                        ) {
                            Button("Supprimer", role: .destructive) { Task { await delete() } }
                        } message: {
                            Text("Les copies exportées et le texte affiché sur l’accueil de cet iPhone seront conservés.")
                        }
                }
            }
            .alert("Suppression impossible", isPresented: $deleteFailed) {
                Button("OK", role: .cancel) {}
            } message: {
                Text("Vérifie ta connexion au compagnon et réessaie.")
            }
    }

    @ViewBuilder
    private var content: some View {
        if let detail {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if entry.incomplete {
                        Label("Appel interrompu · Incomplet", systemImage: "exclamationmark.circle")
                            .font(.footnote)
                            .foregroundStyle(.orange)
                    }
                    if entry.truncated {
                        Label("Transcription partielle", systemImage: "info.circle")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    Text(verbatim: detail.text).textSelection(.enabled)
                    if detail.canExport {
                        Divider()
                        exportControl(detail)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
            }
        } else if let loadError {
            ContentUnavailableView {
                Label("Transcription indisponible", systemImage: "text.bubble")
            } description: {
                Text(loadError)
            } actions: {
                Button("Réessayer") { Task { await load() } }
            }
        } else {
            ProgressView("Chargement…")
        }
    }

    @ViewBuilder
    private func exportControl(_ detail: TranscriptText) -> some View {
        if exporting {
            ProgressView("Préparation de la copie…")
        } else {
            if let result = exportResult {
                Label(result.message, systemImage: result == .prepared ? "checkmark.circle.fill" : "exclamationmark.triangle")
                    .font(.subheadline)
                    .foregroundStyle(result == .prepared ? Color.green : Color.secondary)
            }
            if exportResult?.canRetry ?? true {
                Text("Pour une ancienne conversation ou un nouvel essai après un échec de l’archivage automatique.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Button {
                    confirmExport = true
                } label: {
                    Label(exportResult == nil ? "Archiver manuellement pour le Brain" : "Réessayer l’export",
                          systemImage: "tray.and.arrow.down")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(deleting)
                .confirmationDialog(
                    "Archiver cette transcription pour le Brain ?",
                    isPresented: $confirmExport,
                    titleVisibility: .visible
                ) {
                    Button("Conserver une copie privée") {
                        Task { await export(detail) }
                    }
                    Button("Annuler", role: .cancel) {}
                } message: {
                    Text("Le texte de la conversation peut contenir des informations privées. L’archive reste disponible après suppression ou expiration de l’historique. Aucune connaissance n’est validée automatiquement.")
                }
            }
        }
    }

    private func export(_ detail: TranscriptText) async {
        guard !deleting, !exporting, exportResult?.canRetry ?? true else { return }
        exporting = true
        defer { exporting = false }
        exportResult = await history.prepareExport(detail)
    }

    private func load() async {
        loadError = nil
        do {
            detail = try await history.detail(for: entry)
        } catch CompanionError.unexpected(status: 404) {
            loadError = "Cette transcription a expiré ou a été supprimée."
        } catch {
            loadError = "Vérifie ta connexion au compagnon et réessaie."
        }
    }

    private func delete() async {
        guard !deleting, !exporting else { return }
        deleting = true
        defer { deleting = false }
        do {
            try await history.delete(entry)
            dismiss()
        } catch {
            deleteFailed = true
        }
    }
}

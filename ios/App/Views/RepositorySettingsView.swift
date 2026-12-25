import SwiftUI

struct RepositorySettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @StateObject private var model: RepositorySettingsModel
    @State private var confirmDiscard = false
    @State private var confirmArchive = false

    init(model: RepositorySettingsModel) {
        _model = StateObject(wrappedValue: model)
    }

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("Dépôts GitHub")
                .navigationBarTitleDisplayMode(.inline)
                .task { if model.response == nil { await model.load() } }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Annuler") {
                            if model.hasChanges { confirmDiscard = true } else { dismiss() }
                        }
                        .disabled(model.response != nil && model.isBusy)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        if model.response != nil && model.isBusy {
                            ProgressView().accessibilityLabel("Mise à jour des dépôts")
                        } else {
                            Button("Enregistrer") {
                                if !model.draft.brain.isEmpty && model.response?.brain != model.draft.brain {
                                    confirmArchive = true
                                } else {
                                    save()
                                }
                            }
                            .disabled(!model.canSave)
                            .confirmationDialog(
                                "Activer l’archivage automatique dans \(model.draft.brain) ?",
                                isPresented: $confirmArchive,
                                titleVisibility: .visible
                            ) {
                                Button("Enregistrer et activer") { save() }
                                Button("Annuler", role: .cancel) {}
                            } message: {
                                Text("Les réponses de T3 peuvent contenir des informations privées. L’archive reste disponible après suppression de l’historique. Les anciennes conversations ne seront pas archivées automatiquement.")
                            }
                        }
                    }
                }
                .confirmationDialog("Abandonner les choix de dépôts ?", isPresented: $confirmDiscard, titleVisibility: .visible) {
                    Button("Abandonner", role: .destructive) { dismiss() }
                    Button("Continuer à modifier", role: .cancel) {}
                }
        }
        .interactiveDismissDisabled(model.hasChanges || (model.response != nil && model.isBusy))
    }

    private func save() {
        Task { if await model.save() { dismiss() } }
    }

    @ViewBuilder
    private var content: some View {
        if let response = model.response {
            Form {
                repository("Compétences", selection: $model.draft.skills, choices: response.availableSkills,
                           help: "Codex utilisera ces compétences à la prochaine session de raisonnement. Les fichiers AGENTS.md et CLAUDE.md du projet restent en place.")
                repository("Brain", selection: $model.draft.brain, choices: response.availableBrains,
                           help: "Choisir un Brain active l’archivage automatique à la fin de chaque nouvelle conversation. Le texte brut des réponses de T3 reste dans un dossier privé hors du dépôt, sans audio. Seule une référence est ajoutée dans raw. Aucune réponse ne devient automatiquement une connaissance validée.\n\nChoisis « Aucun » pour arrêter les prochains exports. Les copies existantes sont conservées.")
                if let message = model.errorMessage {
                    Section {
                        Text(message).foregroundStyle(.red)
                        Button("Recharger les choix enregistrés") { Task { await model.load() } }
                    } footer: {
                        Text("Le rechargement remplace les choix non enregistrés.")
                    }
                }
            }
            .disabled(model.isBusy)
        } else if let message = model.errorMessage {
            ContentUnavailableView {
                Label("Dépôts indisponibles", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            } actions: {
                Button("Réessayer") { Task { await model.load() } }
            }
        } else {
            ProgressView("Chargement des dépôts…")
        }
    }

    private func repository(_ name: String, selection: Binding<String>, choices: [String], help: String) -> some View {
        let stale = !selection.wrappedValue.isEmpty && !choices.contains(selection.wrappedValue)
        return Section {
            Picker(name, selection: selection) {
                Text("Aucun").tag("")
                if stale {
                    Text(selection.wrappedValue).tag(selection.wrappedValue).disabled(true)
                }
                ForEach(choices, id: \.self) { Text($0).tag($0) }
            }
            .disabled(choices.isEmpty && !stale)
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                if stale {
                    Text("Ce dépôt n’est plus disponible. Choisis « Aucun » ou un autre dépôt.")
                        .foregroundStyle(.orange)
                }
                if choices.isEmpty {
                    Text("Aucun dépôt autorisé. Ajoute un dépôt pour « \(name) » sur le compagnon, puis rouvre cet écran.")
                }
                Text(help)
            }
        }
    }
}

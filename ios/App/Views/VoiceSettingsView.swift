import SwiftUI

struct VoiceSettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @EnvironmentObject private var session: VoiceSessionController
    @StateObject private var model: VoiceSettingsModel
    @State private var confirmDiscard = false
    @State private var showRepositories = false

    init(model: VoiceSettingsModel) {
        _model = StateObject(wrappedValue: model)
    }

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("Réglages vocaux")
                .navigationBarTitleDisplayMode(.inline)
                .task { await model.load() }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Annuler") {
                            stopPreview()
                            if model.hasChanges { confirmDiscard = true } else { dismiss() }
                        }
                        .disabled(model.isSaving)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        if model.isSaving {
                            ProgressView().accessibilityLabel("Enregistrement en cours")
                        } else {
                            Button("Enregistrer") {
                                stopPreview()
                                Task { if await model.save() { dismiss() } }
                            }
                            .disabled(!model.canSave)
                        }
                    }
                }
                .confirmationDialog("Abandonner les modifications ?", isPresented: $confirmDiscard, titleVisibility: .visible) {
                    Button("Abandonner", role: .destructive) { dismiss() }
                    Button("Continuer à modifier", role: .cancel) {}
                }
        }
        .sheet(isPresented: $showRepositories) {
            RepositorySettingsView(model: model.makeRepositorySettingsModel())
        }
        .onChange(of: model.draft.codexVoice) { stopPreview() }
        .onChange(of: scenePhase) { if scenePhase == .background { stopPreview() } }
        .onDisappear { stopPreview() }
        .interactiveDismissDisabled(model.hasChanges || model.isSaving)
    }

    @ViewBuilder
    private var content: some View {
        if let response = model.response {
            Form {
                Section {
                    TextField("T3 Voice", text: Binding(
                        get: { model.draft.assistantName ?? "" },
                        set: { model.draft.assistantName = $0 }
                    ))
                    .accessibilityLabel("Nom de l’assistant")
                    .autocorrectionDisabled()
                    .disabled(model.isSaving)
                } header: {
                    Text("Nom de l’assistant")
                } footer: {
                    if model.draft.validName {
                        Text("Il se présentera sous ce nom dès la prochaine conversation. Laisse vide pour revenir à T3 Voice.")
                    } else {
                        Text("Commence par une lettre ou un chiffre. 32 caractères maximum, sans emoji.").foregroundStyle(.red)
                    }
                }
                Section {
                    Picker("Voix Codex", selection: $model.draft.codexVoice) {
                        Text("Par défaut").tag("")
                        if !model.draft.codexVoice.isEmpty && !response.voices.contains(model.draft.codexVoice) {
                            Text(model.draft.codexVoice).tag(model.draft.codexVoice)
                        }
                        ForEach(response.voices, id: \.self) { voice in
                            Text(voice.capitalized).tag(voice)
                        }
                    }
                    .disabled(response.voices.isEmpty && model.draft.codexVoice.isEmpty)
                    if response.voices.isEmpty {
                        Text("Liste des voix indisponible.").foregroundStyle(.secondary)
                    }
                    preview
                } footer: {
                    Text("Chaque aperçu en français utilise le quota Codex. Le micro reste fermé et l’extrait n’apparaît pas dans l’historique.")
                }
                Section {
                    Picker("Longueur des réponses", selection: $model.draft.verbosity) {
                        Text("Minimale").tag(VoiceSettings.Verbosity.minimal)
                        Text("Concise").tag(VoiceSettings.Verbosity.concise)
                        Text("Détaillée").tag(VoiceSettings.Verbosity.detailed)
                    }
                } footer: {
                    Text("Ces réglages s’appliqueront à la prochaine conversation sur cet iPhone.")
                }
                instructions
                reasoning
                Section {
                    Button("Compétences et Brain", systemImage: "folder.badge.gearshape") {
                        stopPreview()
                        showRepositories = true
                    }
                } header: {
                    Text("Dépôts GitHub")
                } footer: {
                    Text("Ces choix facultatifs s’enregistrent séparément. Le compagnon propose les dépôts configurés sur le serveur.")
                }
                Section {
                    Button("Rétablir les réglages vocaux par défaut") { model.reset() }
                        .disabled(model.draft == response.defaults)
                } footer: {
                    Text("Appuie sur Enregistrer pour appliquer les modifications.")
                }
            }
            .disabled(model.isSaving)
            .scrollDismissesKeyboard(.interactively)
            .safeAreaInset(edge: .bottom) {
                if let message = model.errorMessage {
                    Text(message)
                        .font(.callout)
                        .foregroundStyle(.red)
                        .frame(maxWidth: .infinity)
                        .padding()
                        .background(.bar)
                }
            }
        } else if let message = model.errorMessage {
            ContentUnavailableView {
                Label("Réglages indisponibles", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            } actions: {
                Button("Réessayer") { Task { await model.load() } }
            }
        } else {
            ProgressView("Chargement…")
        }
    }

    private func stopPreview() {
        Task { await session.stopPreview() }
    }

    @ViewBuilder
    private var preview: some View {
        HStack(spacing: 12) {
            if session.previewState == .idle {
                Button("Écouter la voix", systemImage: "play.circle.fill") {
                    let voice = model.draft.codexVoice
                    Task { await session.startPreview(voice: voice) }
                }
            } else {
                Button(action: stopPreview) {
                    Label("Arrêter", systemImage: "stop.circle.fill")
                }
                .disabled(session.previewState == .stopping)
                if session.previewState == .playing {
                    Image(systemName: "waveform")
                        .symbolEffect(.variableColor.iterative, options: .repeating)
                        .accessibilityLabel("Aperçu en cours")
                } else {
                    ProgressView().controlSize(.small)
                        .accessibilityLabel(session.previewState == .stopping ? "Arrêt en cours" : "Connexion en cours")
                }
            }
            Spacer(minLength: 0)
            Button {
                session.togglePreviewSpeaker()
            } label: {
                Image(systemName: session.previewSpeaker ? "speaker.wave.3.fill" : "speaker.fill")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(session.previewSpeaker ? Color.white : Color.primary)
                    .frame(width: 44, height: 44)
                    .background(session.previewSpeaker ? Color.indigo : Color.secondary.opacity(0.14), in: Circle())
            }
            .accessibilityLabel("Haut-parleur de l’aperçu")
            .accessibilityValue(session.previewSpeaker ? "Activé" : "Désactivé")
            .disabled(session.previewState != .idle && session.previewState != .playing)
        }
        .buttonStyle(.borderless)
        .disabled(session.state != .idle)
        if session.state != .idle {
            Text("Termine la conversation pour écouter la voix.")
                .font(.footnote).foregroundStyle(.secondary)
        } else if let message = session.previewError {
            Text(message).font(.footnote).foregroundStyle(.red)
        }
    }

    private var instructions: some View {
        Section {
            TextEditor(text: $model.draft.instructions)
                .frame(minHeight: 150)
                .accessibilityLabel("Instructions personnalisées")
        } header: {
            Text("Instructions personnalisées")
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                Text("\(model.draft.instructions.utf16.count) / \(VoiceSettings.instructionLimit)")
                    .foregroundStyle(model.draft.instructions.utf16.count <= VoiceSettings.instructionLimit ? Color.secondary : Color.red)
                if model.draft.instructions.utf16.count > VoiceSettings.instructionLimit {
                    Text("Raccourcis les instructions pour enregistrer.").foregroundStyle(.red)
                }
                Text("Le compagnon transmet ces instructions au modèle vocal. N’y mets aucun secret. Les confirmations obligatoires restent en place.")
            }
        }
    }

    private var reasoning: some View {
        Section {
            Picker("Modèle", selection: Binding(
                get: { model.draft.codexModel },
                set: { model.selectModel($0) }
            )) {
                if model.availableEfforts.isEmpty {
                    Text(model.draft.codexModel).tag(model.draft.codexModel)
                }
                ForEach(model.availableModels, id: \.model) { option in
                    Text(option.model).tag(option.model)
                }
            }
            .disabled(model.availableModels.isEmpty)
            Picker("Effort", selection: $model.draft.codexReasoningEffort) {
                if !model.availableEfforts.contains(model.draft.codexReasoningEffort) {
                    Text(model.draft.codexReasoningEffort).tag(model.draft.codexReasoningEffort)
                }
                ForEach(model.availableEfforts, id: \.self) { effort in
                    Text(effort).tag(effort)
                }
            }
            .disabled(model.availableEfforts.isEmpty)
        } header: {
            Text("Raisonnement Codex")
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                Text("Ces choix concernent les demandes confiées à Codex. La voix reste la même.")
                if model.availableModels.isEmpty {
                    Text("Catalogue Codex indisponible. Tu peux modifier les autres réglages.")
                } else if !model.availableEfforts.contains(model.draft.codexReasoningEffort) {
                    Text("Ce choix ne figure pas dans le catalogue actuel de Codex.")
                }
            }
        }
    }
}

import SwiftUI

struct ActivityView: View {
    @EnvironmentObject private var model: AppModel
    @State private var confirmForget = false
    @State private var showSettings = false
    @State private var showHistory = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 24) {
                    VoiceOrb()
                    AssistantTranscript()
                    content
                }
                .padding(.horizontal, 18)
                .padding(.bottom, 24)
            }
            .background {
                LinearGradient(
                    colors: [Color(red: 0.075, green: 0.079, blue: 0.18), Color(red: 0.033, green: 0.041, blue: 0.087)],
                    startPoint: .top, endPoint: .bottom
                )
                .ignoresSafeArea()
            }
            .navigationTitle("T3 Voice")
            .navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .bottom, spacing: 0) { VoiceControls() }
            .refreshable { await model.refreshActivity() }
            .task { await model.refreshActivity() }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        Button("Historique vocal", systemImage: "clock") { showHistory = true }
                        Divider()
                        Button("Oublier ce compagnon", systemImage: "minus.circle", role: .destructive) {
                            confirmForget = true
                        }
                    } label: {
                        Label("Compagnon", systemImage: "ellipsis.circle")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Réglages vocaux", systemImage: "gearshape") { showSettings = true }
                        .labelStyle(.iconOnly)
                }
            }
            .sheet(isPresented: $showHistory) {
                TranscriptHistoryView(history: model.makeTranscriptHistory())
            }
            .sheet(isPresented: $showSettings) {
                VoiceSettingsView(model: model.makeVoiceSettingsModel())
            }
            .confirmationDialog(
                "Oublier ce compagnon ?",
                isPresented: $confirmForget,
                titleVisibility: .visible
            ) {
                Button("Oublier", role: .destructive) { Task { await model.forget() } }
            } message: {
                Text("Le jeton est effacé de cet iPhone. Pour le révoquer sur le serveur, lance « t3-voice devices revoke ».")
            }
        }
        .preferredColorScheme(.dark)
        .tint(Color(red: 0.72, green: 0.72, blue: 1))
    }

    @ViewBuilder
    private var content: some View {
        switch model.activityStatus {
        case .loading:
            ProgressView("Chargement des conversations…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case let .failed(message):
            ContentUnavailableView {
                Label("Activité indisponible", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            } actions: {
                Button("Réessayer") { Task { await model.refreshActivity() } }
                    .buttonStyle(.bordered)
            }
        case let .loaded(activity):
            let waitingStates = ["waiting_for_input", "waiting_for_approval"]
            if activity.running.isEmpty && activity.finished.isEmpty {
                ContentUnavailableView {
                    Label("Aucune conversation", systemImage: "bubble.left.and.bubble.right")
                } description: {
                    Text("Tes tâches en cours et celles des dernières 24 heures apparaîtront ici.")
                }
            } else {
                section("À traiter", items: activity.running.filter { waitingStates.contains($0.state) })
                section("En cours", items: activity.running.filter { !waitingStates.contains($0.state) })
                section("Terminées", items: activity.finished, detail: "24 dernières heures")
            }
        }
    }

    @ViewBuilder
    private func section(_ title: String, items: [ActivityItem], detail: String? = nil) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    Text(title).font(.title3.bold())
                    Text(items.count, format: .number)
                        .font(.caption.bold().monospacedDigit())
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(.white.opacity(0.09), in: Capsule())
                    if let detail {
                        Spacer()
                        Text(detail).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)

                VStack(alignment: .leading, spacing: 0) {
                    ForEach(items) { item in
                        if item.id != items.first?.id { Divider() }
                        ConversationRow(item: item)
                            .padding(.vertical, 15)
                    }
                }
                .padding(.horizontal, 15)
                .background(.white.opacity(0.052), in: RoundedRectangle(cornerRadius: 20))
                .overlay {
                    RoundedRectangle(cornerRadius: 20).strokeBorder(.white.opacity(0.08))
                }
            }
        }
    }
}

private struct ConversationRow: View {
    let item: ActivityItem
    @Environment(\.dynamicTypeSize) private var typeSize

    private var status: (icon: String, color: Color) {
        switch item.state {
        case "waiting_for_input": ("bubble.left.fill", .orange)
        case "waiting_for_approval": ("hand.raised.fill", .orange)
        case "running": ("waveform", .cyan)
        case "completed": ("checkmark", .green)
        case "failed": ("exclamationmark.triangle.fill", .red)
        default: ("bubble.left", .secondary)
        }
    }

    private var updated: Date? {
        (try? Date(item.updatedAt, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(item.updatedAt, strategy: .iso8601))
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            if !typeSize.isAccessibilitySize {
                Image(systemName: status.icon)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(status.color)
                    .frame(width: 38, height: 38)
                    .background(status.color.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                    .accessibilityHidden(true)
            }

            VStack(alignment: .leading, spacing: 5) {
                Text(item.title)
                    .font(.headline)
                    .fixedSize(horizontal: false, vertical: true)
                if let project = item.project, !project.isEmpty {
                    Label(project, systemImage: "folder")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) { metadata }.fixedSize()
                    VStack(alignment: .leading, spacing: 4) { metadata }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var metadata: some View {
        Text(ActivityItem.label(for: item.state))
            .fontWeight(.medium)
        if let updated {
            Text(updated, format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
        }
    }
}

private struct AssistantTranscript: View {
    @EnvironmentObject private var session: VoiceSessionController
    @State private var showTranscript = false
    @State private var confirmClear = false

    var body: some View {
        if !session.transcript.isEmpty {
            Button {
                showTranscript = true
            } label: {
                VStack(alignment: .leading, spacing: 9) {
                    HStack {
                        Label("Réponses de T3", systemImage: "captions.bubble")
                            .font(.subheadline.bold())
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption.bold())
                    }
                    .foregroundStyle(.tint)
                    Text(verbatim: String(session.transcript.suffix(240)))
                        .lineLimit(3)
                        .truncationMode(.head)
                        .multilineTextAlignment(.leading)
                }
                .padding(16)
                .background(.indigo.opacity(0.16), in: RoundedRectangle(cornerRadius: 20))
            }
            .buttonStyle(.plain)
            .accessibilityHint("Afficher toutes les réponses de cette session")
            .sheet(isPresented: $showTranscript) {
                NavigationStack {
                    ScrollView {
                        Text(verbatim: session.transcript)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding()
                    }
                    .defaultScrollAnchor(.bottom, for: .initialOffset)
                    .navigationTitle("Réponses de T3")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Fermer") { showTranscript = false }
                        }
                        ToolbarItem(placement: .topBarTrailing) {
                            Button("Effacer", role: .destructive) { confirmClear = true }
                                .confirmationDialog(
                                    "Effacer les réponses affichées sur cet iPhone ?",
                                    isPresented: $confirmClear,
                                    titleVisibility: .visible
                                ) {
                                    Button("Effacer de cet iPhone", role: .destructive) {
                                        showTranscript = false
                                        session.clearTranscript()
                                    }
                                } message: {
                                    Text("L’historique vocal du compagnon reste inchangé.")
                                }
                        }
                    }
                }
            }
        }
    }
}

private struct VoiceControls: View {
    @EnvironmentObject private var session: VoiceSessionController

    var body: some View {
        switch session.state {
        case .connecting, .live:
            ViewThatFits(in: .horizontal) {
                HStack {
                    sessionLabel.fixedSize()
                    Spacer()
                    controls
                }
                VStack(spacing: 8) { sessionLabel; controls }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(.bar)
        default:
            EmptyView()
        }
    }

    private var muted: Bool { session.state == .live(muted: true) }

    private var sessionLabel: some View {
        Label(session.state.label ?? "", systemImage: muted ? "mic.slash.fill" : "mic.fill")
            .font(.headline)
            .foregroundStyle(muted ? Color.secondary : Color.cyan)
    }

    private var controls: some View {
        HStack(spacing: 10) {
            if session.state.isLive {
                Button {
                    Task { await session.toggleMute() }
                } label: {
                    Label(muted ? "Activer le micro" : "Couper le micro", systemImage: muted ? "mic.slash.fill" : "mic.fill")
                        .frame(width: 48, height: 48)
                        .contentShape(Circle())
                }
                .background(.quaternary, in: Circle())
                Button {
                    session.toggleSpeaker()
                } label: {
                    Label("Haut-parleur", systemImage: session.speaker ? "speaker.wave.3.fill" : "speaker.fill")
                        .frame(width: 48, height: 48)
                        .contentShape(Circle())
                }
                .foregroundStyle(session.speaker ? Color.white : Color.primary)
                .background(session.speaker ? Color.indigo : Color.secondary.opacity(0.12), in: Circle())
                .accessibilityValue(session.speaker ? "Activé" : "Désactivé")
            }
            Button(role: .destructive) {
                Task { await session.end() }
            } label: {
                Label("Fin", systemImage: "phone.down.fill")
                    .frame(width: 58, height: 48)
                    .contentShape(Capsule())
            }
            .foregroundStyle(.white)
            .background(.red, in: Capsule())
        }
        .labelStyle(.iconOnly)
        .font(.title3)
        .buttonStyle(.plain)
    }
}

/// CarPlay allows up to five states. Keep authentication on the phone.
enum CarPlayStatus: String, CaseIterable {
    case idle = "Aucune conversation en cours"
    case connecting = "Connexion…"
    case listening = "À l’écoute"
    case muted = "En sourdine"
    case ending = "Fin…"

    init(_ state: SessionState) {
        switch state {
        case .idle, .authenticating: self = .idle
        case .connecting: self = .connecting
        case .live(muted: false): self = .listening
        case .live(muted: true): self = .muted
        case .ending: self = .ending
        }
    }
}

import SwiftUI

struct VoiceOrb: View {
    @EnvironmentObject private var session: VoiceSessionController
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var label: String {
        switch session.state {
        case .idle: "Toucher pour parler"
        case .authenticating: "Authentification…"
        default: session.state.label ?? ""
        }
    }

    var body: some View {
        VStack(spacing: 4) {
            if session.state == .idle {
                Button {
                    Task { await session.start() }
                } label: {
                    artwork
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Parler à T3")
            } else {
                artwork
            }
            if let failure = session.lastFailure {
                Text(failure.message)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                    .padding(.top, 6)
            }
        }
        .frame(maxWidth: .infinity)
    }

    private var artwork: some View {
        let muted = session.state == .live(muted: true)
        let active = session.state == .connecting || session.state.isLive
        let level = !reduceMotion && session.state.isLive ? min(1, sqrt(session.audioLevel) * 2) : 0
        return VStack(spacing: 2) {
            ZStack {
                Circle()
                    .fill(.indigo.opacity(0.32))
                    .blur(radius: 40)
                    .scaleEffect(0.9)
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [Color(red: 0.08, green: 0.08, blue: 0.19), .indigo.opacity(0.6)],
                            center: .center, startRadius: 10, endRadius: 92
                        )
                    )
                    .scaleEffect(0.73)
                Aura(animated: active && !reduceMotion, level: level)
                waveform(level: level)
                    .animation(reduceMotion ? nil : .linear(duration: 0.1), value: level)
            }
            .frame(width: 218, height: 218)
            .saturation(muted ? 0.15 : 1)
            .accessibilityHidden(true)
            Text(label)
                .font(.headline)
                .multilineTextAlignment(.center)
        }
        .foregroundStyle(.white)
        .contentShape(Rectangle())
    }

    private func waveform(level: Double) -> some View {
        let bars: [CGFloat] = [10, 23, 39, 20, 52, 33, 15, 26, 10]
        return HStack(spacing: 4) {
            ForEach(bars.indices, id: \.self) { index in
                Capsule()
                    .frame(width: 5, height: bars[index] * (1 + CGFloat(level) * 0.65))
            }
        }
        .shadow(color: .cyan.opacity(0.5), radius: 10)
    }
}

/// The contour drift shows session state. Only the call audio level drives the amplitude.
private struct Aura: View {
    let animated: Bool
    let level: Double

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !animated)) { timeline in
            let phase = animated ? timeline.date.timeIntervalSinceReferenceDate : 0
            Canvas { context, size in
                let center = CGPoint(x: size.width / 2, y: size.height / 2)
                let colors = Gradient(colors: [.cyan, .indigo, .purple, .mint, .cyan])
                let light = GraphicsContext.Shading.conicGradient(colors, center: center)
                context.blendMode = .plusLighter
                for index in 0...22 {
                    let t = Double(index) / 22
                    var path = Path()
                    for sample in 0..<120 {
                        let angle = Double(sample) * 2 * .pi / 120
                        let wave = sin(3 * angle + phase + 4 * t) + 0.5 * cos(5 * angle - phase + 6 * t)
                        let radius = 72 + 16 * t + (6 + 6 * level) * wave
                        let point = CGPoint(
                            x: center.x + CGFloat(radius * cos(angle)),
                            y: center.y + CGFloat(radius * sin(angle))
                        )
                        if sample == 0 { path.move(to: point) } else { path.addLine(to: point) }
                    }
                    path.closeSubpath()
                    context.opacity = index.isMultiple(of: 7) ? 0.8 : 0.32
                    context.stroke(path, with: light, lineWidth: 1)
                }
            }
        }
    }
}

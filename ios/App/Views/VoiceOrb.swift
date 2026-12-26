import SwiftUI

struct VoiceOrb: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var session: VoiceSessionController
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var label: String {
        switch session.state {
        case .idle: "Toucher pour parler"
        case .authenticating: "Authentification…"
        case .live where session.waveform.speaker == .assistant: "\(model.assistantName) parle"
        case .live where session.waveform.speaker == .microphone: "Tu parles"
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
                .accessibilityLabel("Parler à \(model.assistantName)")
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
        let wave = session.waveform
        let level = reduceMotion ? 0 : (wave.bars.last ?? 0)
        let accent: Color = wave.speaker == .assistant ? .purple : .cyan
        return VStack(spacing: 2) {
            ZStack {
                Circle()
                    .fill(accent.opacity(0.13 + level * 0.25))
                    .blur(radius: 40)
                    .scaleEffect(0.9)
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [Color(red: 0.08, green: 0.08, blue: 0.19), .indigo.opacity(0.6)],
                            center: .center, startRadius: 10, endRadius: 155
                        )
                    )
                    .scaleEffect(0.73)
                Aura(animated: wave.speaker != .quiet && !reduceMotion, level: level)
                waveform(accent: accent)
                    .animation(reduceMotion ? nil : .linear(duration: 0.05), value: wave.bars)
            }
            .aspectRatio(1, contentMode: .fit)
            .frame(maxWidth: 360)
            .saturation(muted && wave.speaker != .assistant ? 0.15 : 1)
            .accessibilityHidden(true)
            Text(label)
                .font(.title3.weight(.semibold))
                .multilineTextAlignment(.center)
        }
        .foregroundStyle(.white)
        .contentShape(Rectangle())
    }

    private func waveform(accent: Color) -> some View {
        let idle: [Double] = [0.18, 0.46, 0.82, 0.38, 1, 0.64, 0.27, 0.53, 0.18]
        let live = session.state.isLive && !reduceMotion
        let bars = live ? session.waveform.bars : idle
        return GeometryReader { proxy in
            let side = proxy.size.width
            HStack(spacing: side * 0.019) {
                ForEach(bars.indices, id: \.self) { index in
                    Capsule()
                        .frame(width: side * 0.023, height: side * (0.023 + CGFloat(bars[index]) * (live ? 0.44 : 0.29)))
                }
            }
            .frame(width: side, height: side)
            .shadow(color: accent.opacity(0.7), radius: 12)
        }
    }
}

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
                        let radius = (72 + 16 * t + (6 + 6 * level) * wave) * Double(size.width) / 218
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

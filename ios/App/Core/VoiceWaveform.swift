import Foundation

struct VoiceWaveform: Equatable {
    enum Speaker { case quiet, microphone, assistant }
    private(set) var speaker: Speaker = .quiet
    private(set) var bars = Array(repeating: 0.0, count: 9)

    mutating func append(local: Double, remote: Double) {
        let peak = max(local, remote)
        var amplitude = 0.0
        if peak > 0.005 {
            // Keep the dominant track through small fluctuations when both are audible.
            let bias = speaker == .assistant ? 1.2 : (speaker == .microphone ? 0.83 : 1)
            let next: Speaker = remote * bias > local ? .assistant : .microphone
            if next != speaker { self = VoiceWaveform() }
            speaker = next
            let sample = next == .assistant ? remote : local
            amplitude = log1p(40 * sample) / log(41.0)
        }
        bars.removeFirst()
        bars.append(amplitude)
        if !bars.contains(where: { $0 > 0 }) { speaker = .quiet }
    }
}

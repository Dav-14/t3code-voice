import Foundation

/// WebRTC reports cumulative energy and duration for each audio track.
/// Keep separate baselines so a replacement track cannot inherit another's energy.
struct AudioMeter {
    struct Sample: Sendable {
        let id: String
        let remote: Bool
        let timestamp: Double
        let energy: Double?
        let duration: Double?
        let level: Double?

        init?(id: String, type: String, timestamp: Double, values: [String: NSObject]) {
            guard type == "media-source" || type == "inbound-rtp" else { return nil }
            if let kind = (values["kind"] ?? values["mediaType"]) as? String, kind != "audio" { return nil }
            self.id = id
            remote = type == "inbound-rtp"
            self.timestamp = timestamp
            func number(_ key: String) -> Double? {
                guard let value = (values[key] as? NSNumber)?.doubleValue, value.isFinite else { return nil }
                return value
            }
            energy = number("totalAudioEnergy").flatMap { $0 >= 0 ? $0 : nil }
            duration = number("totalSamplesDuration").flatMap { $0 >= 0 ? $0 : nil }
            level = number("audioLevel").map { max(0, min(1, $0)) }
        }
    }

    private struct Track {
        let sample: Sample
        let advancedAt: TimeInterval
        let level: Double
    }

    // WebRTC can serve the same cached report on adjacent display frames.
    static let staleAfter: TimeInterval = 0.15
    private var tracks: [String: Track] = [:]

    mutating func update(_ samples: [Sample], at now: TimeInterval) -> (local: Double, remote: Double) {
        var current: [String: Track] = [:]
        var local = 0.0, remote = 0.0
        for sample in samples {
            let track = measure(sample, at: now)
            current[sample.id] = track
            if sample.remote {
                remote = max(remote, track.level)
            } else {
                local = max(local, track.level)
            }
        }
        tracks = current
        return (local, remote)
    }

    private func measure(_ sample: Sample, at now: TimeInterval) -> Track {
        let fallback = Track(sample: sample, advancedAt: now, level: sample.level ?? 0)
        guard let last = tracks[sample.id], sample.remote == last.sample.remote else { return fallback }
        let stale = now - last.advancedAt >= Self.staleAfter
        if sample.timestamp == last.sample.timestamp {
            return Track(sample: sample, advancedAt: last.advancedAt, level: stale ? 0 : last.level)
        }
        guard let energy = sample.energy, let previousEnergy = last.sample.energy,
              let duration = sample.duration, let previousDuration = last.sample.duration else { return fallback }
        let elapsed = duration - previousDuration
        let delta = energy - previousEnergy
        if elapsed == 0, delta == 0 {
            // Some sources expose both counters as zero but still update audioLevel.
            if let level = sample.level, level != last.sample.level { return fallback }
            let silent = stale || sample.level == 0
            return Track(sample: sample, advancedAt: last.advancedAt, level: silent ? 0 : last.level)
        }
        // Never average across a long pause, a counter reset or an impossible energy delta.
        guard !stale, elapsed > 0, delta >= 0, delta <= elapsed else { return fallback }
        return Track(sample: sample, advancedAt: now, level: (delta / elapsed).squareRoot())
    }
}

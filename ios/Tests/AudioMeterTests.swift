import XCTest
@testable import T3Voice

final class AudioMeterTests: XCTestCase {
    private var meter = AudioMeter()

    private func sample(_ id: String = "mic", remote: Bool = false, timestamp: Double = 1,
                        energy: Double? = nil, duration: Double? = nil, level: Double? = nil) -> AudioMeter.Sample {
        var values: [String: NSObject] = ["kind": "audio" as NSString]
        if let energy { values["totalAudioEnergy"] = NSNumber(value: energy) }
        if let duration { values["totalSamplesDuration"] = NSNumber(value: duration) }
        if let level { values["audioLevel"] = NSNumber(value: level) }
        return AudioMeter.Sample(id: id, type: remote ? "inbound-rtp" : "media-source",
                                 timestamp: timestamp, values: values)!
    }

    func testIntervalRMSDistinguishesLocalAndRemoteAndOverridesStaleLevel() {
        let start = meter.update([
            sample(energy: 2, duration: 10, level: 0.1),
            sample("speaker", remote: true, energy: 1, duration: 5)
        ], at: 0)
        XCTAssertEqual(start.local, 0.1)
        XCTAssertEqual(start.remote, 0)
        let next = meter.update([
            sample(timestamp: 2, energy: 2.0125, duration: 10.05, level: 0.9),
            sample("speaker", remote: true, timestamp: 2, energy: 1.002, duration: 5.05)
        ], at: 0.05)
        XCTAssertEqual(next.local, 0.5, accuracy: 1e-8)
        XCTAssertEqual(next.remote, 0.2, accuracy: 1e-8)
        let silent = meter.update([sample(timestamp: 3, energy: 2.0125, duration: 10.10, level: 1)], at: 0.1)
        XCTAssertEqual(silent.local, 0)
        XCTAssertEqual(silent.remote, 0)
    }

    func testCachedReportsAndStalledCountersExpireWithoutPulsingOrReplaying() {
        let initial = sample(energy: 1, duration: 2, level: 0.6)
        XCTAssertEqual(meter.update([initial], at: 0).local, 0.6)
        XCTAssertEqual(meter.update([initial], at: 0.05).local, 0.6)
        let stalled = sample(timestamp: 2, energy: 1, duration: 2, level: 0.6)
        XCTAssertEqual(meter.update([stalled], at: 0.15).local, 0)
        XCTAssertEqual(meter.update([stalled], at: 0.3).local, 0)
        XCTAssertEqual(meter.update([sample(timestamp: 3, energy: 1.05, duration: 2.2, level: 0.2)], at: 0.35).local, 0.2)
    }

    func testOnlyAudioLevelAndMissingOrInvalidValuesStayBounded() {
        XCTAssertEqual(meter.update([sample(level: 0.3)], at: 0).local, 0.3)
        XCTAssertEqual(meter.update([sample(timestamp: 2, level: 0)], at: 0.05).local, 0)
        XCTAssertEqual(meter.update([sample(timestamp: 3, level: .nan)], at: 0.1).local, 0)
        XCTAssertEqual(meter.update([sample(timestamp: 4, level: 2)], at: 0.15).local, 1)
        XCTAssertEqual(meter.update([], at: 0.2).local, 0)
        XCTAssertEqual(meter.update([sample(energy: .infinity, duration: 1, level: -1)], at: 0.25).local, 0)
    }

    func testCountersResetAndNewTracksDoNotMixBaselines() {
        _ = meter.update([sample(energy: 3, duration: 6)], at: 0)
        let reset = meter.update([sample(timestamp: 2, energy: 0, duration: 0, level: 0.2)], at: 0.05)
        XCTAssertEqual(reset.local, 0.2)
        let next = meter.update([
            sample(timestamp: 3, energy: 0.008, duration: 0.05),
            sample("other", timestamp: 3, energy: 9, duration: 10, level: 0.3)
        ], at: 0.1)
        XCTAssertEqual(next.local, 0.4, accuracy: 1e-8)
        meter = AudioMeter()
        XCTAssertEqual(meter.update([sample(timestamp: 4, energy: 0.02, duration: 0.1)], at: 0.15).local, 0)
    }

    func testChangingAudioLevelStillWorksIfCountersRemainZero() {
        let start = sample(energy: 0, duration: 0, level: 0)
        let speaking = sample(timestamp: 2, energy: 0, duration: 0, level: 0.4)
        let silent = sample(timestamp: 3, energy: 0, duration: 0, level: 0)
        XCTAssertEqual(meter.update([start], at: 0).local, 0)
        XCTAssertEqual(meter.update([speaking], at: 0.05).local, 0.4)
        XCTAssertEqual(meter.update([silent], at: 0.1).local, 0)
    }

    func testIgnoresVideoAndUnrelatedWebRTCStatistics() {
        XCTAssertNil(AudioMeter.Sample(id: "cam", type: "inbound-rtp", timestamp: 1,
                                       values: ["kind": "video" as NSString]))
        XCTAssertNil(AudioMeter.Sample(id: "network", type: "candidate-pair", timestamp: 1, values: [:]))
    }
}

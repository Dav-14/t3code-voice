import AVFoundation
import XCTest
@testable import T3Voice

final class PreviewAudioDeviceTests: XCTestCase {
    func testPreviewErasesReusedOutputBeforeSendingSilence() {
        var samples = [Int16](repeating: 123, count: 480)
        samples.withUnsafeMutableBytes { bytes in
            var list = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(bytes.count),
                                      mData: bytes.baseAddress)
            )
            XCTAssertFalse(PreviewAudioDevice.clearForPreview(&list, frames: 481))
            XCTAssertTrue(PreviewAudioDevice.clearForPreview(&list, frames: 480))
        }
        XCTAssertTrue(samples.allSatisfy { $0 == 0 })
    }

    func testNoSendingBeforeInitialization() {
        let device = PreviewAudioDevice { XCTFail("Unexpected playback failure") }
        XCTAssertFalse(device.startRecording())
        XCTAssertFalse(device.isRecording)
        XCTAssertTrue(device.stopRecording())
    }
}

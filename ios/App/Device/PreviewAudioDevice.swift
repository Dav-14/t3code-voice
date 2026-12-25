import AVFoundation
import WebRTC

/// A receive-only SDP direction controls network traffic. A dedicated output device
/// also keeps WebRTC's duplex voice processing unit away from the microphone.
/// WebRTC serializes the device callbacks on its audio device thread.
final class PreviewAudioDevice: NSObject, RTCAudioDevice {
    private var delegate: RTCAudioDeviceDelegate?
    private var engine: AVAudioEngine?
    private let failed: () -> Void

    init(failed: @escaping () -> Void) {
        self.failed = failed
    }

    let deviceOutputSampleRate = 48_000.0
    let outputIOBufferDuration = AVAudioSession.sharedInstance().ioBufferDuration
    let outputNumberOfChannels = 1
    let outputLatency = AVAudioSession.sharedInstance().outputLatency
    var isInitialized: Bool { delegate != nil }
    var isPlayoutInitialized: Bool { isInitialized }
    var isPlaying: Bool { engine?.isRunning == true }

    func initialize(with delegate: RTCAudioDeviceDelegate) -> Bool {
        self.delegate = delegate
        return true
    }

    func initializePlayout() -> Bool { isInitialized }

    func startPlayout() -> Bool {
        if isPlaying { return true }
        guard let pull = delegate?.getPlayoutData,
              let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: deviceOutputSampleRate,
                                      channels: 1, interleaved: true),
              let output = AVAudioFormat(standardFormatWithSampleRate: deviceOutputSampleRate, channels: 1)
        else {
            failed()
            return false
        }
        let source = AVAudioSourceNode(format: pcm) { silent, timestamp, frames, buffers in
            var flags = AudioUnitRenderActionFlags()
            let status = pull(&flags, timestamp, 0, frames, buffers)
            silent.pointee = ObjCBool(flags.contains(.unitRenderAction_OutputIsSilence))
            return status
        }
        let engine = AVAudioEngine()
        engine.attach(source)
        engine.connect(source, to: engine.mainMixerNode, format: output)
        do {
            try engine.start()
            self.engine = engine
            return true
        } catch {
            failed()
            return false
        }
    }

    func stopPlayout() -> Bool {
        engine?.stop()
        engine = nil
        return true
    }

    func terminateDevice() -> Bool {
        _ = stopPlayout()
        delegate = nil
        return true
    }

    // WebRTC queries both sets of formats even for a playback-only device.
    let deviceInputSampleRate = 48_000.0
    let inputIOBufferDuration = 0.01
    let inputNumberOfChannels = 1
    let inputLatency = 0.0
    let isRecordingInitialized = false
    let isRecording = false
    func initializeRecording() -> Bool { false }
    func startRecording() -> Bool { false }
    func stopRecording() -> Bool { true }
}

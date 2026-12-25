import AVFoundation
import WebRTC
import Synchronization

/// Codex needs continuous incoming audio frames to play the preview. Drive
/// synthetic silence from the output clock without ever opening an input node.
final class PreviewAudioDevice: NSObject, RTCAudioDevice {
    private let sending = Atomic<Bool>(false)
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
        guard let pull = delegate?.getPlayoutData, let send = delegate?.deliverRecordedData,
              let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: deviceOutputSampleRate,
                                      channels: 1, interleaved: true),
              let output = AVAudioFormat(standardFormatWithSampleRate: deviceOutputSampleRate, channels: 1)
        else {
            failed()
            return false
        }
        let source = AVAudioSourceNode(format: pcm) { [weak self] silent, timestamp, frames, buffers in
            // Both sides use mono Int16 at 48 kHz. Clear the scratch space
            // before sending, then let WebRTC fill it with remote audio.
            if let self, self.isRecording {
                guard Self.clearForPreview(buffers, frames: frames) else { return kAudio_ParamError }
                var inputFlags = AudioUnitRenderActionFlags()
                let result = send(&inputFlags, timestamp, 0, frames, buffers, nil, nil)
                guard result == noErr else { return result }
            }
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
        _ = stopRecording()
        _ = stopPlayout()
        delegate = nil
        return true
    }

    static func clearForPreview(_ buffers: UnsafeMutablePointer<AudioBufferList>, frames: UInt32) -> Bool {
        let bytes = Int(frames) * MemoryLayout<Int16>.stride
        guard buffers.pointee.mNumberBuffers == 1,
              buffers.pointee.mBuffers.mNumberChannels == 1,
              Int(buffers.pointee.mBuffers.mDataByteSize) == bytes,
              let data = buffers.pointee.mBuffers.mData else { return false }
        memset(data, 0, bytes)
        return true
    }

    var deviceInputSampleRate: Double { deviceOutputSampleRate }
    var inputIOBufferDuration: TimeInterval { outputIOBufferDuration }
    let inputNumberOfChannels = 1
    let inputLatency = 0.0
    var isRecordingInitialized: Bool { isInitialized }
    var isRecording: Bool { sending.load(ordering: .relaxed) }
    func initializeRecording() -> Bool { isInitialized }
    func startRecording() -> Bool {
        guard isInitialized else { return false }
        sending.store(true, ordering: .relaxed)
        return true
    }
    func stopRecording() -> Bool {
        sending.store(false, ordering: .relaxed)
        return true
    }
}

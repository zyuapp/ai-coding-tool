import AVFoundation
import Observation

/// The microphone while Send is held: 16 kHz mono WAV, the format the computer's speech model reads,
/// with how loud it is for the waveform. A recording stops itself at the length the computer accepts.
@MainActor
@Observable
final class VoiceRecorder {
    nonisolated static let maximumSeconds: TimeInterval = 120
    private static let bars = 36

    /// The latest loudness readings, oldest first, each from 0 to 1.
    private(set) var levels: [Float] = Array(repeating: 0, count: VoiceRecorder.bars)
    private(set) var recording = false
    /// When the microphone started hearing, for the elapsed time beside the wave.
    private(set) var startedAt: Date?

    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var meter: Task<Void, Never>?
    /// Names the latest start, so one overtaken while the microphone was asked for records nothing.
    @ObservationIgnored private var attempt = 0

    enum Failure: LocalizedError {
        case denied, unavailable
        var errorDescription: String? {
            switch self {
            case .denied: "Allow the microphone for AI Coding Tool in Settings to dictate."
            case .unavailable: "The microphone could not start."
            }
        }
    }

    func start() async throws {
        attempt += 1
        let mine = attempt
        guard await AVAudioApplication.requestRecordPermission() else { throw Failure.denied }
        guard mine == attempt else { throw CancellationError() }
        cancel()
        let created = try await Self.audio { try Self.open() }
        guard mine == attempt else {
            Self.close(created)
            throw CancellationError()
        }
        recorder = created
        recording = true
        startedAt = Date()
        levels = Array(repeating: 0, count: Self.bars)
        meter = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(50))
                self?.sample()
            }
        }
    }

    private func sample() {
        guard let recorder, recorder.isRecording else { return }
        recorder.updateMeters()
        let level = max(0, min(1, (recorder.averagePower(forChannel: 0) + 55) / 50))
        levels = Array(levels.dropFirst()) + [level]
    }

    /// The recording so far, as WAV bytes, and the microphone let go.
    func stop() async -> Data? {
        guard let recorder else { return nil }
        release()
        return try? await Self.audio { Self.close(recorder, keeping: true) }
    }

    func cancel() {
        guard let recorder else { return }
        release()
        Self.close(recorder)
    }

    private func release() {
        meter?.cancel()
        meter = nil
        recorder = nil
        recording = false
        startedAt = nil
    }

    /// The audio session blocks while the microphone's route changes, as a Bluetooth headset's does,
    /// so its calls run here, off the main thread and one at a time.
    private nonisolated static let queue = DispatchQueue(label: "com.zyuapp.aicodingtool.phone.voice", qos: .userInitiated)
    /// How many recordings hold the audio session, counted on the queue.
    private nonisolated(unsafe) static var held = 0

    private nonisolated static func audio<Value>(_ work: @escaping @Sendable () throws -> Value) async throws -> Value {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { continuation.resume(with: Result { try work() }) }
        }
    }

    private nonisolated static func open() throws -> AVAudioRecorder {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try session.setActive(true)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("hold-\(UUID().uuidString).wav")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
        ]
        let created = try AVAudioRecorder(url: url, settings: settings)
        created.isMeteringEnabled = true
        guard created.record(forDuration: maximumSeconds) else { throw Failure.unavailable }
        held += 1
        return created
    }

    /// Ends a recording without waiting for the microphone to be let go.
    private nonisolated static func close(_ recorder: AVAudioRecorder) {
        queue.async { _ = close(recorder, keeping: false) }
    }

    private nonisolated static func close(_ recorder: AVAudioRecorder, keeping: Bool) -> Data? {
        recorder.stop()
        held -= 1
        let recording = keeping ? try? Data(contentsOf: recorder.url) : nil
        try? FileManager.default.removeItem(at: recorder.url)
        /// Letting go of the microphone can take a moment, so the recording is handed over first.
        queue.async {
            if held == 0 { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
        }
        return recording
    }
}

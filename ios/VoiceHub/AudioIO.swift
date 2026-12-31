import AVFoundation

/// The iPhone's microphone and speaker for one Codex session.
///
/// The engine runs from start() to stop() with the microphone tap installed,
/// because iOS does not let an app begin recording while the screen is locked.
/// Samples leave the phone only between openMic() and closeMic().
final class AudioIO: @unchecked Sendable {
    var onMic: (UInt32, Data) -> Void = { _, _ in }
    var onPlayed: (UInt32) -> Void = { _ in }
    /// nil when audio runs, otherwise why it does not.
    var onProblem: (String?) -> Void = { _ in }

    /// Speech waits for this much audio, so an uneven network does not break up
    /// the first words. A short reply starts after the same time regardless.
    private static let startFrames = 2
    private static let startDelay = 0.2

    private struct Item { let id: UInt32; let buffer: AVAudioPCMBuffer }

    private let queue = DispatchQueue(label: "voice-hub.audio")
    private let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
    private let micFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
    private var engine = AVAudioEngine()
    private var speech = AVAudioPlayerNode()
    private var cues = AVAudioPlayerNode()
    private var pending: [Item] = []
    private var generation = 0 // completions from before a flush or restart do not count
    private var running = false
    private var failures = 0
    private var observers: [NSObjectProtocol] = []

    private let micLock = NSLock()
    private var micNumber: UInt32?

    // MARK: Lifecycle

    func start() {
        queue.async { [self] in
            guard !running else { return }
            running = true
            failures = 0
            observe()
            restart()
        }
    }

    func stop() {
        closeMic()
        queue.async { [self] in
            running = false
            generation += 1
            pending = []
            observers.forEach(NotificationCenter.default.removeObserver)
            observers = []
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    /// Call when the app returns to the foreground: a phone call can end
    /// without iOS telling the app it may continue.
    func recover() {
        queue.async { [self] in if running, !engine.isRunning { failures = 0; restart() } }
    }

    private func observe() {
        let center = NotificationCenter.default
        func on(_ name: Notification.Name, _ action: @escaping (Notification) -> Void) {
            observers.append(center.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
                self?.queue.async { if self?.running == true { action(note) } }
            })
        }
        on(.AVAudioEngineConfigurationChange) { [weak self] note in
            // Headphones came or went, so the engine has stopped.
            if note.object as? AVAudioEngine === self?.engine { self?.restart() }
        }
        on(AVAudioSession.interruptionNotification) { [weak self] note in
            let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            if type == AVAudioSession.InterruptionType.ended.rawValue { self?.restart() }
        }
        on(AVAudioSession.mediaServicesWereResetNotification) { [weak self] _ in self?.restart() }
    }

    /// Builds the audio graph for the current devices and replays what has not been heard.
    private func restart() {
        generation += 1
        engine.stop()
        engine = AVAudioEngine()
        speech = AVAudioPlayerNode()
        cues = AVAudioPlayerNode()
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try session.setActive(true)
            for player in [speech, cues] {
                engine.attach(player)
                engine.connect(player, to: engine.mainMixerNode, format: format)
            }
            try installMicrophone()
            engine.prepare()
            try engine.start()
            // Playing on an engine that a device change just stopped is a crash.
            guard engine.isRunning else { throw Self.error("the audio device changed") }
            failures = 0
            cues.play()
            let waiting = pending
            pending = []
            waiting.forEach(schedule)
            onProblem(nil)
        } catch {
            // A headset that is connecting has no working microphone for a moment.
            failures += 1
            if failures == 4 { onProblem("The iPhone's audio did not start: \(error.localizedDescription)") }
            guard failures < 15 else { return }
            let failed = engine
            queue.asyncAfter(deadline: .now() + 0.5) { [self] in if running, engine === failed { restart() } }
        }
    }

    private static func error(_ text: String) -> NSError {
        NSError(domain: "VoiceHub", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
    }

    // MARK: Microphone

    func openMic(_ number: UInt32) { micLock.withLock { micNumber = number } }
    func closeMic() { micLock.withLock { micNumber = nil } }

    private func installMicrophone() throws {
        #if DEBUG
        if let file = ProcessInfo.processInfo.environment["MIC_FILE"] { return playMicFile(file) }
        #endif
        let input = engine.inputNode
        let hardware = input.outputFormat(forBus: 0)
        guard hardware.sampleRate > 0, hardware.channelCount > 0,
              let converter = AVAudioConverter(from: hardware, to: micFormat) else {
            throw Self.error("no microphone is available")
        }
        let micFormat = micFormat
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(hardware.sampleRate / 10), format: hardware) { [weak self] buffer, _ in
            guard let self, let number = self.micLock.withLock({ self.micNumber }) else { return }
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16000 / hardware.sampleRate) + 32
            guard let output = AVAudioPCMBuffer(pcmFormat: micFormat, frameCapacity: capacity) else { return }
            var used = false
            converter.convert(to: output, error: nil) { _, status in
                status.pointee = used ? .noDataNow : .haveData
                defer { used = true }
                return used ? nil : buffer
            }
            guard output.frameLength > 0, let samples = output.int16ChannelData else { return }
            self.onMic(number, Data(bytes: samples[0], count: Int(output.frameLength) * 2))
        }
    }

    #if DEBUG
    /// Tests have no microphone to speak into: feed a 16 kHz mono WAV file instead.
    private func playMicFile(_ path: String) {
        guard let wav = FileManager.default.contents(atPath: path),
              let header = wav.range(of: Data("data".utf8)) else { return }
        let samples = Data(wav[(header.upperBound + 4)...])
        var position = 0
        var lastNumber: UInt32?
        let current = engine
        func tick() {
            guard running, current === engine else { return }
            if let number = micLock.withLock({ micNumber }) {
                if number != lastNumber { lastNumber = number; position = 0 }
                let chunk = samples.dropFirst(position).prefix(3200)
                position += 3200
                onMic(number, chunk.isEmpty ? Data(count: 3200) : Data(chunk))
            }
            queue.asyncAfter(deadline: .now() + 0.1, execute: tick)
        }
        tick()
    }
    #endif

    // MARK: Speaker

    func play(_ id: UInt32, _ pcm: Data) {
        queue.async { [self] in
            let count = pcm.count / 2
            guard count > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)) else { return }
            buffer.frameLength = AVAudioFrameCount(count)
            pcm.withUnsafeBytes { raw in
                for i in 0..<count {
                    let sample = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))
                    buffer.floatChannelData![0][i] = Float(sample) / 32768
                }
            }
            schedule(Item(id: id, buffer: buffer))
        }
    }

    /// Drops speech that has not been heard yet.
    func flush() {
        queue.async { [self] in
            generation += 1
            pending = []
            speech.stop()
        }
    }

    /// A cue with a number belongs to the reply and plays after it.
    func cue(_ name: String, id: UInt32?) {
        queue.async { [self] in
            guard let buffer = Self.cueBuffer(name, format) else {
                if let id { onPlayed(id) }
                return
            }
            if let id { schedule(Item(id: id, buffer: buffer)) }
            else if engine.isRunning { cues.scheduleBuffer(buffer) }
        }
    }

    private func schedule(_ item: Item) {
        pending.append(item)
        guard running, engine.isRunning else { return } // restart() schedules it
        let current = generation
        speech.scheduleBuffer(item.buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            self?.queue.async {
                guard let self, current == self.generation else { return }
                self.pending.removeAll { $0.id <= item.id }
                if self.pending.isEmpty { self.speech.pause() } // build up a reserve again
                self.onPlayed(item.id)
            }
        }
        guard !speech.isPlaying else { return }
        if pending.count >= Self.startFrames { speech.play() }
        else {
            queue.asyncAfter(deadline: .now() + Self.startDelay) { [self] in
                if current == generation, !pending.isEmpty, engine.isRunning, !speech.isPlaying { speech.play() }
            }
        }
    }

    private static func cueBuffer(_ name: String, _ format: AVAudioFormat) -> AVAudioPCMBuffer? {
        if let url = Bundle.main.url(forResource: name, withExtension: "wav"),
           let file = try? AVAudioFile(forReading: url),
           let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
           (try? file.read(into: buffer)) != nil, buffer.format.sampleRate == format.sampleRate, buffer.format.channelCount == 1 {
            return buffer
        }
        // The Mac's own system sounds are not on the iPhone. "basso" means an error.
        let pitch = name == "basso" ? 220.0 : 1200.0
        let seconds = name == "basso" ? 0.25 : 0.08
        let count = Int(seconds * format.sampleRate)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)) else { return nil }
        buffer.frameLength = AVAudioFrameCount(count)
        for i in 0..<count {
            let fade = 1 - Double(i) / Double(count)
            buffer.floatChannelData![0][i] = Float(sin(2 * .pi * pitch * Double(i) / format.sampleRate) * fade * 0.25)
        }
        return buffer
    }
}

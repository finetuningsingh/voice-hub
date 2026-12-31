import AVFoundation
import SwiftUI

@MainActor @Observable
final class AppModel {
    private(set) var paired: Bool
    private(set) var state = Connection.State.connecting
    private(set) var sessions: [Session] = []
    private(set) var conversations: [Conversation] = []
    private(set) var folders: [String] = []
    private(set) var turn = Turn()
    private(set) var screen = ""
    private(set) var starting = false
    private(set) var microphoneDenied = false
    /// The session on screen. Its audio plays and records on this iPhone.
    private(set) var current: String?
    var notice: String?

    @ObservationIgnored private var connection: Connection?
    @ObservationIgnored private let audio = AudioIO()
    @ObservationIgnored private var noticeTimer: Task<Void, Never>?

    // Where playback stands, so a reconnect continues at the right frame.
    @ObservationIgnored private var epoch: String?
    @ObservationIgnored private var have: UInt32 = 0
    @ObservationIgnored private var played: UInt32 = 0

    // Speech stays here until the Mac says it has it, so a lost connection
    // loses no words. After a minute without the Mac the recording ends.
    @ObservationIgnored private var micNumber: UInt32?
    @ObservationIgnored private var unheard: [Data] = []
    @ObservationIgnored private var heard = 0
    @ObservationIgnored private var micReady = false
    private static let unheardLimit = 600 // frames of about 100 ms
    @ObservationIgnored private var audioProblem: String?

    #if DEBUG
    @ObservationIgnored private var autopilot = Autopilot()
    #endif

    init() {
        paired = false
        // The main queue keeps audio frames in order; separate tasks need not.
        audio.onMic = { [weak self] number, pcm in DispatchQueue.main.async { self?.record(number, pcm) } }
        audio.onPlayed = { [weak self] id in DispatchQueue.main.async { self?.finished(id) } }
        audio.onProblem = { [weak self] text in DispatchQueue.main.async { self?.audioChanged(text) } }
        #if DEBUG
        if let link = ProcessInfo.processInfo.environment["PAIR_LINK"].flatMap(URL.init(string:)) { _ = pair(link); return }
        #endif
        if let pairing = Pairing.load() { connect(pairing) }
    }

    // MARK: Pairing

    func pair(_ link: URL) -> Bool {
        guard let pairing = Pairing(link: link) else { return false }
        pairing.save()
        closeSession()
        connect(pairing)
        return true
    }

    func unpair() {
        closeSession()
        connection?.close()
        connection = nil
        Pairing.forget()
        paired = false
        sessions = []
        conversations = []
        folders = []
    }

    private func connect(_ pairing: Pairing) {
        connection?.close()
        paired = true
        state = .connecting
        let connection = Connection(pairing)
        self.connection = connection
        connection.onState = { [weak self] in self?.changed($0) }
        connection.onMessage = { [weak self] in self?.receive($0) }
        connection.onAudio = { [weak self] in self?.hear($0, $1) }
        connection.start()
    }

    private func changed(_ new: Connection.State) {
        state = new
        micReady = false
        starting = false
        guard new == .connected else { return }
        refresh()
        if let current { open(current) }
    }

    // MARK: Sessions

    func connectAgain() {
        state = .connecting
        connection?.connect()
    }

    func refresh() { connection?.send(["t": "list"]) }

    func start(folder: String, resume: Conversation? = nil) {
        starting = connection?.send(["t": "start", "cwd": folder, "resume": resume?.id, "title": resume?.title]) ?? false
    }

    func choose(_ id: String) {
        if current != id { enter(id) }
        open(id)
    }

    func closeSession() {
        guard current != nil else { return }
        connection?.send(["t": "close"])
        leave()
    }

    func end(_ id: String) {
        connection?.send(["t": "end", "session": id])
        if current == id { leave() }
    }

    private func open(_ id: String) {
        connection?.send(["t": "open", "session": id, "epoch": epoch, "have": have, "played": played])
    }

    private func enter(_ id: String) {
        leave()
        current = id
        Task {
            microphoneDenied = !(await AVAudioApplication.requestRecordPermission())
            guard current == id else { return }
            audio.start()
            if microphoneDenied, let micNumber { refuseMicrophone(micNumber) }
        }
    }

    private func leave() {
        current = nil
        turn = Turn()
        screen = ""
        epoch = nil
        have = 0
        played = 0
        stopRecording()
        audio.stop()
    }

    // MARK: Talking

    func command(_ name: String) { connection?.send(["t": "cmd", "cmd": name]) }

    /// The last word is still on its way from the microphone when Send is tapped.
    func sendDictation() {
        Task {
            try? await Task.sleep(for: .milliseconds(300))
            if turn.recording { command("stt_submit") }
        }
    }

    func type(_ text: String) -> Bool { connection?.send(["t": "text", "text": text]) ?? false }
    func press(_ key: String) { connection?.send(["t": "key", "session": current, "key": key]) }
    func loadScreen() { if let current { connection?.send(["t": "screen", "session": current]) } }
    func becameActive() { if current != nil { audio.recover() } }

    private func record(_ number: UInt32, _ pcm: Data) {
        guard number == micNumber else { return }
        let frame = AudioFrame.encode(number, pcm)
        unheard.append(frame)
        if micReady { connection?.send(audio: frame) }
        if unheard.count > Self.unheardLimit {
            stopRecording()
            turn.recording = false
            show("Your Mac has been away too long. Recording stopped.")
        }
    }

    private func received(_ count: Int) {
        guard count > heard else { return }
        unheard.removeFirst(min(count - heard, unheard.count))
        heard = count
    }

    private func audioChanged(_ problem: String?) {
        audioProblem = problem
        guard let problem else { return }
        show(problem)
        if let micNumber { refuseMicrophone(micNumber) }
    }

    /// Ends the recording on the Mac, which keeps the words it has as a draft.
    private func refuseMicrophone(_ number: UInt32) {
        stopRecording()
        connection?.send(["t": "micError", "rec": Int(number), "error": "the iPhone's microphone is not available"])
    }

    private func stopRecording() {
        micNumber = nil
        micReady = false
        unheard = []
        heard = 0
        audio.closeMic()
    }

    private func finished(_ id: UInt32) {
        guard let epoch else { return }
        played = max(played, id)
        connection?.send(["t": "played", "id": Int(id), "epoch": epoch])
    }

    private func hear(_ id: UInt32, _ pcm: Data) {
        guard epoch != nil, id > have else { return } // no epoch yet: speech of a session just left
        have = id
        audio.play(id, pcm)
    }

    // MARK: Messages from the Mac

    private func receive(_ m: Incoming) {
        if let session = m.session, session != current, m.t != "started" { return }
        switch m.t {
        case "sessions": sessions = m.sessions ?? []
        case "recent":
            conversations = m.threads ?? []
            folders = m.folders ?? []
            #if DEBUG
            autopilot?.begin(self)
            #endif
        case "started":
            starting = false
            if let id = m.session { enter(id) }
        case "gone":
            leave()
            show("That session has ended.")
        case "attached":
            if m.epoch != epoch { // a different engine: its frame numbers start again
                epoch = m.epoch
                have = 0
                played = 0
                audio.flush()
                stopRecording()
            } else if played > 0 {
                connection?.send(["t": "played", "id": Int(played), "epoch": epoch])
            }
        case "view":
            turn = Turn(m)
            #if DEBUG
            autopilot?.step(self)
            #endif
        case "stop": audio.flush()
        case "cue":
            if let id = m.id {
                guard id > have else { return }
                have = id
            }
            audio.cue(m.name ?? "", id: m.id)
        case "mic": microphone(on: m.on ?? false, number: m.rec ?? 0, heard: m.heard ?? 0)
        case "heard": if m.rec == micNumber { received(m.heard ?? 0) }
        case "screen": screen = m.text ?? ""
        case "banner", "error":
            starting = false
            show(m.text ?? "")
        default: break
        }
    }

    private func microphone(on: Bool, number: UInt32, heard count: Int) {
        guard on else { return stopRecording() }
        if microphoneDenied || audioProblem != nil { return refuseMicrophone(number) }
        if micNumber != number {
            stopRecording()
            heard = count
            micNumber = number
            audio.openMic(number)
        }
        received(count)
        micReady = true
        unheard.forEach { connection?.send(audio: $0) }
    }

    private func show(_ text: String) {
        notice = text
        noticeTimer?.cancel()
        noticeTimer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { self?.notice = nil }
        }
    }
}

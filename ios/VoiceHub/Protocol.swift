import Foundation

/// Messages from the Mac. `t` names the kind; mac/server.mjs is the other end.
struct Incoming: Decodable {
    let t: String
    var session: String?
    var hosts: [String]?
    var sessions: [Session]?
    var threads: [Conversation]?
    var folders: [String]?
    var epoch: String?
    var on: Bool?
    var rec: UInt32?
    var heard: Int?
    var id: UInt32?
    var name: String?
    var text: String?
    var phase: String?
    var recording: Bool?
    var speaking: Bool?
    var converse: Bool?
    var live: String?
    var draft: String?
    var prompt: String?
    var reply: String?
}

struct Session: Decodable, Identifiable, Equatable {
    let id: String
    let cwd: String
    let title: String
    let exited: Bool
    let ready: Bool
}

struct Conversation: Decodable, Identifiable, Equatable {
    let id: String
    let cwd: String
    let title: String
    let updated: Double
}

struct Turn: Equatable {
    var phase = "starting"
    var recording = false
    var speaking = false
    var handsFree = false
    var live = ""
    var draft = ""
    var prompt = ""
    var reply = ""

    /// Codex takes a new message only while its prompt is waiting.
    var canTalk: Bool { phase == "idle" || phase == "done" }
    var needsAttention: Bool { phase == "blocked" || phase == "error" }

    init() {}
    init(_ m: Incoming) {
        phase = m.phase ?? "starting"
        recording = m.recording ?? false
        speaking = m.speaking ?? false
        handsFree = m.converse ?? false
        live = m.live ?? ""
        draft = m.draft ?? ""
        prompt = m.prompt ?? ""
        reply = m.reply ?? ""
    }
}

/// Binary audio frames: a big-endian number, then mono 16-bit PCM.
enum AudioFrame {
    static func encode(_ number: UInt32, _ pcm: Data) -> Data {
        withUnsafeBytes(of: number.bigEndian) { Data($0) } + pcm
    }

    static func decode(_ data: Data) -> (number: UInt32, pcm: Data)? {
        guard data.count > 4 else { return nil }
        return (data.prefix(4).reduce(0) { $0 << 8 | UInt32($1) }, Data(data.dropFirst(4)))
    }
}

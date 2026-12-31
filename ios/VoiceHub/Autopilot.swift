#if DEBUG
import Foundation

/// Stands in for a person in ios/live-test.sh: opens a session in AUTOPILOT's
/// folder, taps Talk once Codex is ready and reports what the app shows.
@MainActor
final class Autopilot {
    private let folder: String
    private var started = false
    private var talked = false
    private var replied = false

    init?() {
        guard let folder = ProcessInfo.processInfo.environment["AUTOPILOT"] else { return nil }
        self.folder = folder
    }

    func begin(_ model: AppModel) {
        guard !started else { return }
        started = true
        model.start(folder: folder)
    }

    func step(_ model: AppModel) {
        let turn = model.turn
        if !talked, turn.canTalk {
            talked = true
            model.command("stt_toggle")
        }
        if !replied, !turn.reply.isEmpty {
            replied = true
            print("AUTOPILOT heard: \(turn.prompt)")
            print("AUTOPILOT reply: \(turn.reply)")
        }
        if replied, turn.recording { print("AUTOPILOT microphone reopened, hands-free \(turn.handsFree)") }
        fflush(stdout)
    }
}
#endif

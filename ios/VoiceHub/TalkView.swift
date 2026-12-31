import SwiftUI

struct TalkView: View {
    @Environment(AppModel.self) private var model
    @State private var showScreen = false
    @State private var typing = false
    @State private var message = ""

    private var turn: Turn { model.turn }
    private var online: Bool { model.state == .connected }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if !turn.prompt.isEmpty {
                        Text(turn.prompt)
                            .padding(12)
                            .background(.tint.opacity(0.15), in: .rect(cornerRadius: 14))
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    if !turn.reply.isEmpty {
                        Text(LocalizedStringKey(turn.reply)).textSelection(.enabled)
                            .accessibilityIdentifier("reply")
                    }
                    if !turn.live.isEmpty {
                        Text(turn.live).foregroundStyle(.secondary).italic()
                    }
                    if !turn.draft.isEmpty {
                        Label("Not sent: “\(turn.draft)”. It is in Codex's prompt. Open Screen and press Return to send it.", systemImage: "tray")
                            .font(.callout).foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
            }
            .defaultScrollAnchor(.bottom)

            VStack(spacing: 14) {
                Text(status).font(.callout).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("status")
                mainButton
                HStack {
                    HandsFreeButton(on: turn.handsFree) { model.command("toggle_converse") }
                    Button("Replay", systemImage: "arrow.counterclockwise") { model.command("tts_replay") }
                        .disabled(turn.reply.isEmpty || turn.recording)
                    Button("Type", systemImage: "keyboard") { typing = true }.disabled(!turn.canTalk)
                    Button("Screen", systemImage: "terminal") { showScreen = true }
                }
                .buttonStyle(.bordered).labelStyle(StackedLabel())
            }
            .padding()
            .background(.bar)
            .disabled(!online)
        }
        .navigationTitle(model.sessions.first { $0.id == model.current }?.title ?? "Codex")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showScreen) { ScreenView() }
        .alert("Message Codex", isPresented: $typing) {
            TextField("Message", text: $message)
            Button("Send") { if model.type(message) { message = "" } }
            Button("Cancel", role: .cancel) {}
        }
    }

    private var status: String {
        if !online { return turn.recording ? "Reconnecting. Keep talking, nothing is lost." : "Reconnecting to your Mac…" }
        if model.microphoneDenied { return "Microphone access is off. Turn it on in Settings > Privacy & Security > Microphone." }
        if turn.recording { return "Listening. Say “bingo” to send." }
        if turn.speaking { return "Codex is talking" }
        if turn.needsAttention { return "Codex is waiting for an answer. Open Screen." }
        switch turn.phase {
        case "working": return "Codex is working"
        case "idle", "done": return "Ready"
        default: return "Codex is starting. If this takes long, open Screen."
        }
    }

    @ViewBuilder private var mainButton: some View {
        if turn.recording {
            HStack {
                BigButton("Cancel", "xmark", .secondary) { model.command("stt_cancel") }
                BigButton("Send", "arrow.up", .green) { model.sendDictation() }
            }
        } else if turn.speaking {
            BigButton("Stop talking", "speaker.slash.fill", .orange) { model.command("tts_stop") }
        } else if turn.phase == "working" {
            BigButton("Interrupt", "stop.fill", .red) { model.press("esc") }
        } else {
            BigButton("Talk", "mic.fill", .accentColor) { model.command("stt_toggle") }
                .disabled(!turn.canTalk || model.microphoneDenied)
        }
    }
}

private struct HandsFreeButton: View {
    let on: Bool, action: () -> Void

    var body: some View {
        let label = Button("Hands-free", systemImage: "infinity", action: action)
            .accessibilityAddTraits(on ? .isSelected : [])
        if on { label.buttonStyle(.borderedProminent) } else { label }
    }
}

private struct BigButton: View {
    let title: String, icon: String, color: Color, action: () -> Void

    init(_ title: String, _ icon: String, _ color: Color, action: @escaping () -> Void) {
        (self.title, self.icon, self.color, self.action) = (title, icon, color, action)
    }

    var body: some View {
        Button(action: action) {
            Label(title, systemImage: icon).font(.title2.bold()).frame(maxWidth: .infinity, minHeight: 64)
        }
        .buttonStyle(.borderedProminent).tint(color)
    }
}

private struct StackedLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        VStack(spacing: 4) {
            configuration.icon.frame(height: 20)
            configuration.title.font(.caption2).lineLimit(1).minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity)
    }
}

/// Codex's terminal, for the questions that need a key: folder trust, a login, a menu.
private struct ScreenView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    private let keys: [(String, String, String)] = [
        ("Up", "arrow.up", "up"), ("Down", "arrow.down", "down"), ("Tab", "arrow.right.to.line", "tab"),
        ("Escape", "escape", "esc"), ("Return", "return", "enter"),
    ]

    var body: some View {
        NavigationStack {
            ScrollView([.horizontal, .vertical]) {
                Text(model.screen).font(.system(size: 9, design: .monospaced)).textSelection(.enabled).padding(8)
            }
            .defaultScrollAnchor(.bottomLeading)
            .safeAreaInset(edge: .bottom) {
                HStack {
                    ForEach(keys, id: \.2) { title, icon, key in
                        Button(title, systemImage: icon) { model.press(key) }.frame(maxWidth: .infinity)
                    }
                }
                .labelStyle(.iconOnly).buttonStyle(.bordered).controlSize(.large)
                .padding().background(.bar)
            }
            .navigationTitle("Codex on your Mac").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
        .task {
            while !Task.isCancelled {
                model.loadScreen()
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }
}

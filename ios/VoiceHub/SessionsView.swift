import SwiftUI

struct SessionsView: View {
    @Environment(AppModel.self) private var model
    @State private var confirmUnpair = false

    var body: some View {
        NavigationStack {
            List {
                ConnectionRow()
                Group {
                if !model.sessions.isEmpty {
                    Section("Running") {
                        ForEach(model.sessions) { session in
                            Button { model.choose(session.id) } label: {
                                Row(title: session.title, detail: session.exited ? "Stopped with an error" : folderName(session.cwd))
                            }
                            .swipeActions { Button("End", role: .destructive) { model.end(session.id) } }
                        }
                    }
                }
                Section("New session in") {
                    ForEach(model.folders, id: \.self) { folder in
                        Button { model.start(folder: folder) } label: {
                            Row(title: folderName(folder), detail: folder)
                        }
                    }
                }
                Section("Continue a conversation") {
                    ForEach(model.conversations) { conversation in
                        Button { model.start(folder: conversation.cwd, resume: conversation) } label: {
                            Row(title: conversation.title, detail: "\(folderName(conversation.cwd)) · \(age(conversation.updated))")
                        }
                    }
                }
                }
                .disabled(model.state != .connected || model.starting)
            }
            .overlay { if model.starting { ProgressView("Starting Codex…").padding().background(.regularMaterial, in: .rect(cornerRadius: 14)) } }
            .refreshable { model.refresh() }
            .navigationTitle("Voice Hub")
            .toolbar {
                Button("Pair again", systemImage: "qrcode") { confirmUnpair = true }
            }
            .confirmationDialog("Forget this Mac?", isPresented: $confirmUnpair, titleVisibility: .visible) {
                Button("Forget and pair again", role: .destructive) { model.unpair() }
            }
            .navigationDestination(isPresented: Binding(
                get: { model.current != nil }, set: { if !$0 { model.closeSession(); model.refresh() } }
            )) { TalkView() }
        }
    }

    private func age(_ time: Double) -> String {
        Date(timeIntervalSince1970: time).formatted(.relative(presentation: .named))
    }
}

func folderName(_ path: String) -> String { (path as NSString).lastPathComponent }

private struct ConnectionRow: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        switch model.state {
        case .connected: EmptyView()
        case .connecting:
            HStack(spacing: 12) {
                ProgressView()
                VStack(alignment: .leading) {
                    Text("Looking for your Mac")
                    Text("Start Voice Hub on your Mac. At home, allow Voice Hub in Settings > Privacy & Security > Local Network. Elsewhere, turn on Tailscale on both.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
        case .failed(let reason):
            VStack(alignment: .leading, spacing: 8) {
                Label(reason, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                Button("Try again") { model.connectAgain() }
            }
        }
    }
}

private struct Row: View {
    let title: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).lineLimit(2).foregroundStyle(.primary)
            Text(detail).font(.footnote).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
        }
    }
}

import SwiftUI

@main
struct VoiceHubApp: App {
    @State private var model = AppModel()
    @State private var badLink = false
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Group {
                if model.paired { SessionsView() } else { PairView() }
            }
            .environment(model)
            .overlay(alignment: .top) {
                if let notice = model.notice {
                    Text(notice)
                        .font(.callout)
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .background(.regularMaterial, in: .rect(cornerRadius: 14))
                        .padding()
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.default, value: model.notice)
            .onOpenURL { badLink = !model.pair($0) }
            .alert("Invalid Voice Hub pairing code", isPresented: $badLink) {}
            .onChange(of: phase) { if phase == .active { model.becameActive() } }
        }
    }
}

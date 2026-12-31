import AVFoundation
import SwiftUI
import VisionKit

struct PairView: View {
    @Environment(AppModel.self) private var model
    @State private var scanning = false
    @State private var link = ""
    @State private var invalid = false
    @State private var cameraOff = false

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Spacer()
            Image(systemName: "iphone.gen3.radiowaves.left.and.right")
                .font(.system(size: 52)).foregroundStyle(.tint)
            Text("Connect to your Mac").font(.largeTitle.bold())
            Text("Open Terminal in the voice-hub folder on your Mac and run")
            Text("./voice-hub")
                .font(.body.monospaced())
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary, in: .rect(cornerRadius: 10))
            Text("Scan the QR code in that window once. Voice Hub saves the connection on this iPhone.")
            Spacer()
            if DataScannerViewController.isSupported {
                Button {
                    Task {
                        if await AVCaptureDevice.requestAccess(for: .video) { scanning = true } else { cameraOff = true }
                    }
                } label: {
                    Label("Scan pairing code", systemImage: "qrcode.viewfinder").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).controlSize(.large)
            }
            TextField("Or paste the pairing link", text: $link)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .textFieldStyle(.roundedBorder)
                .onSubmit { use(link) }
        }
        .padding(24)
        .sheet(isPresented: $scanning) {
            CodeScanner { scanning = false; use($0) }.ignoresSafeArea()
        }
        .alert("Invalid Voice Hub pairing code", isPresented: $invalid) {}
        .alert("Camera access is off", isPresented: $cameraOff) {} message: {
            Text("Turn it on in Settings > Apps > Voice Hub, or scan the code with the Camera app.")
        }
    }

    private func use(_ text: String) {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), model.pair(url) else {
            invalid = true
            return
        }
    }
}

private struct CodeScanner: UIViewControllerRepresentable {
    let found: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(found) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
        try? scanner.startScanning()
    }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private var found: ((String) -> Void)?
        init(_ found: @escaping (String) -> Void) { self.found = found }

        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for case .barcode(let code) in items {
                guard let text = code.payloadStringValue, let report = found else { continue }
                found = nil
                scanner.stopScanning()
                report(text)
            }
        }
    }
}

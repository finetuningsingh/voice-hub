import CryptoKit
import Foundation
import Network

/// One WebSocket to the Mac that reconnects until it is closed.
@MainActor
final class Connection: NSObject {
    enum State: Equatable { case connecting, connected, failed(String) }

    var onState: (State) -> Void = { _ in }
    var onMessage: (Incoming) -> Void = { _ in }
    var onAudio: (UInt32, Data) -> Void = { _, _ in }

    private var pairing: Pairing
    private var loop: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private let pin: CertificatePin
    private let session: URLSession
    private let path = NWPathMonitor()

    init(_ pairing: Pairing) {
        self.pairing = pairing
        pin = CertificatePin(pairing.fingerprint)
        session = URLSession(configuration: .ephemeral, delegate: pin, delegateQueue: nil)
        super.init()
    }

    /// The Mac closes with this code when another iPhone connects.
    private static let replaced = 4001

    func start() {
        // Moving between Wi-Fi and cellular can leave a dead socket looking open.
        path.pathUpdateHandler = { [weak self] _ in Task { @MainActor in self?.checkAlive(within: 3) } }
        path.start(queue: .main)
        connect()
    }

    /// Starts over, for example after another iPhone took the connection.
    func connect() {
        loop?.cancel()
        socket?.cancel()
        loop = Task { [weak self] in
            var pause = 0.5
            while !Task.isCancelled {
                guard let self else { return }
                switch await self.connectOnce() {
                case .lost: pause = 0.5
                case .replaced: return
                case .unreachable: break
                }
                try? await Task.sleep(for: .seconds(pause))
                pause = min(pause * 2, 5)
            }
        }
    }

    func close() {
        loop?.cancel()
        path.cancel()
        socket?.cancel(with: .goingAway, reason: nil)
        session.invalidateAndCancel()
    }

    /// Returns false when there is no connection to carry the message.
    @discardableResult
    func send(_ message: [String: Any?]) -> Bool {
        guard let socket, let data = try? JSONSerialization.data(withJSONObject: message.compactMapValues { $0 }),
              let text = String(data: data, encoding: .utf8) else { return false }
        socket.send(.string(text)) { _ in }
        return true
    }

    func send(audio: Data) { socket?.send(.data(audio)) { _ in } }

    private enum Outcome { case unreachable, lost, replaced }

    /// Tries each address of the Mac, then stays with the first that answers
    /// until it fails.
    private func connectOnce() async -> Outcome {
        for host in pairing.hosts where !Task.isCancelled {
            guard let url = Pairing.address(host, pairing.port) else { continue }
            pin.reset()
            var request = URLRequest(url: url)
            request.setValue("Bearer \(pairing.token)", forHTTPHeaderField: "Authorization")
            let task = session.webSocketTask(with: request)
            let timeout = Task { try await Task.sleep(for: .seconds(4)); task.cancel() }
            var connected = false
            task.resume()
            do {
                // The Mac speaks first, so its greeting proves the connection.
                let greeting = try await task.receive()
                timeout.cancel()
                try Task.checkCancellation() // unpaired meanwhile: save nothing
                // Use this address first next time.
                pairing.hosts = [host] + pairing.hosts.filter { $0 != host }
                pairing.save()
                connected = true
                socket = task
                onState(.connected)
                handle(greeting)
                let heartbeat = Task { [weak self] in
                    while !Task.isCancelled {
                        try await Task.sleep(for: .seconds(10))
                        self?.checkAlive(within: 8)
                    }
                }
                defer {
                    heartbeat.cancel()
                    if socket === task { socket = nil }
                    if !Task.isCancelled { onState(.connecting) }
                }
                while true { handle(try await task.receive()) }
            } catch {
                timeout.cancel()
                if Task.isCancelled { return .lost }
                if connected {
                    guard task.closeCode.rawValue == Self.replaced else { return .lost }
                    onState(.failed("Another iPhone is using this Mac."))
                    return .replaced
                }
                if (task.response as? HTTPURLResponse)?.statusCode == 401 {
                    onState(.failed("Your Mac has a new pairing code. Scan it to reconnect."))
                } else if pin.mismatch {
                    onState(.failed("Another computer answered at your Mac's address, or your Mac was set up again. Scan the code on your Mac."))
                }
            }
        }
        return .unreachable
    }

    private func checkAlive(within seconds: Double) {
        guard let socket else { return }
        let timeout = Task { try await Task.sleep(for: .seconds(seconds)); socket.cancel() }
        socket.sendPing { error in if error == nil { timeout.cancel() } }
    }

    private func handle(_ message: URLSessionWebSocketTask.Message) {
        switch message {
        case .data(let data):
            if let frame = AudioFrame.decode(data) { onAudio(frame.number, frame.pcm) }
        case .string(let text):
            guard let incoming = try? JSONDecoder().decode(Incoming.self, from: Data(text.utf8)) else { return }
            if let hosts = incoming.hosts { learn(hosts) }
            onMessage(incoming)
        @unknown default: break
        }
    }

    /// The Mac's addresses change (new Wi-Fi, Tailscale turned on). Keep the
    /// one in use first and take the rest from the Mac.
    private func learn(_ hosts: [String]) {
        guard let current = pairing.hosts.first else { return }
        pairing.hosts = [current] + hosts.filter { $0 != current }
        pairing.save()
    }
}

/// Accepts the certificate from the pairing code and nothing else.
private final class CertificatePin: NSObject, URLSessionDelegate, @unchecked Sendable {
    private let expected: String
    private let lock = NSLock()
    private var refused = false
    var mismatch: Bool { lock.withLock { refused } }

    init(_ fingerprint: String) { expected = fingerprint }

    func reset() { lock.withLock { refused = false } }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first
        else { return completionHandler(.cancelAuthenticationChallenge, nil) }
        let digest = Data(SHA256.hash(data: SecCertificateCopyData(leaf) as Data)).base64URL
        lock.withLock { refused = digest != expected }
        if digest == expected { completionHandler(.useCredential, URLCredential(trust: trust)) }
        else { completionHandler(.cancelAuthenticationChallenge, nil) }
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

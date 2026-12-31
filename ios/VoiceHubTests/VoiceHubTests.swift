import XCTest
@testable import VoiceHub

final class VoiceHubTests: XCTestCase {
    private let fingerprint = String(repeating: "x_-", count: 14) + "A"

    func testPairingLinkFromTheMac() throws {
        let link = try XCTUnwrap(URL(string: "voicehub://pair?h=mac.local,mac.example.test,192.0.2.1&p=8790&t=a-b_c&f=\(fingerprint)"))
        let pairing = try XCTUnwrap(Pairing(link: link))
        XCTAssertEqual(pairing.hosts, ["mac.local", "mac.example.test", "192.0.2.1"])
        XCTAssertEqual(pairing.port, 8790)
        XCTAssertEqual(pairing.token, "a-b_c")
        XCTAssertEqual(pairing.fingerprint, fingerprint)
    }

    func testOtherLinksAreRefused() throws {
        for text in ["https://pair?h=a&p=1&t=t&f=\(fingerprint)", "voicehub://pair?h=a&p=1&t=t", "voicehub://pair?h=a&p=1&t=t&f=short", "voicehub://pair?h=&p=1&t=t&f=\(fingerprint)",
                     "voicehub://pair?h=a&p=0&t=t&f=\(fingerprint)", "voicehub://other?h=a&p=1&t=t&f=\(fingerprint)"] {
            XCTAssertNil(Pairing(link: try XCTUnwrap(URL(string: text))), text)
        }
    }

    func testAudioFramesMatchTheMac() throws {
        let frame = AudioFrame.encode(0x01020304, Data([5, 6]))
        XCTAssertEqual([UInt8](frame), [1, 2, 3, 4, 5, 6])
        let decoded = try XCTUnwrap(AudioFrame.decode(frame))
        XCTAssertEqual(decoded.number, 0x01020304)
        XCTAssertEqual([UInt8](decoded.pcm), [5, 6])
        XCTAssertNil(AudioFrame.decode(Data([0, 0, 0, 1])))
    }

    func testTalkNeedsAWaitingPrompt() {
        for (phase, allowed) in ["idle": true, "done": true, "working": false, "blocked": false, "starting": false] {
            var turn = Turn()
            turn.phase = phase
            XCTAssertEqual(turn.canTalk, allowed, phase)
        }
    }
}

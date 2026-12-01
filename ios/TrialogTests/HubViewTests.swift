import XCTest
@testable import Trialog

/// The app opens the phone page (/m), and a hub without one (older than v0.4) its own page at /.
final class HubViewTests: XCTestCase {
    let hub = URL(string: "https://hub.example.com/")!

    func testTheAppOpensThePhonePage() {
        XCTAssertEqual(HubView.phoneURL(hub).absoluteString, "https://hub.example.com/m")
        XCTAssertEqual(HubView.phoneURL(URL(string: "http://localhost:3000/")!).absoluteString, "http://localhost:3000/m")
    }

    func testThePhonePageIsKnownByItsPath() {
        XCTAssertTrue(HubView.isPhonePage(URL(string: "https://hub.example.com/m")))
        XCTAssertTrue(HubView.isPhonePage(URL(string: "https://hub.example.com/m/")))
        XCTAssertTrue(HubView.isPhonePage(URL(string: "https://hub.example.com/m?tab=chat&msg=42")))
        XCTAssertFalse(HubView.isPhonePage(URL(string: "https://hub.example.com/")))
        XCTAssertFalse(HubView.isPhonePage(URL(string: "https://hub.example.com/roadmap")))
        XCTAssertFalse(HubView.isPhonePage(URL(string: "https://hub.example.com/mail")))
        XCTAssertFalse(HubView.isPhonePage(nil))
    }

    /// A tapped push opens its place on this phone's hub (card rm_64834d23d06f4952).
    func testATappedPushOpensItsPlaceOnThisHub() {
        XCTAssertEqual(Push.openURL(userInfo: ["open": "/m?screen=decision%3Adc_31"], hub: hub)?.absoluteString, "https://hub.example.com/m?screen=decision%3Adc_31")
        XCTAssertEqual(Push.openURL(userInfo: ["open": "/m?msg=42"], hub: hub)?.absoluteString, "https://hub.example.com/m?msg=42")
        XCTAssertEqual(Push.openURL(userInfo: ["open": "/m?tab=roadmap"], hub: URL(string: "http://localhost:3000/")!)?.absoluteString, "http://localhost:3000/m?tab=roadmap")
        XCTAssertEqual(Push.openURL(userInfo: ["open": "/m", "level": "needs-you"], hub: hub)?.absoluteString, "https://hub.example.com/m")
    }

    func testAPushCanNotSendTheAppElsewhere() {
        for open in ["https://evil.example.com/m", "//evil.example.com/m", "/roadmap", "/m/../admin", "/mail", "/m?x=1#frag", "/m?x=a b", "/m?next=/admin", "/m?", "m?msg=1", "/m?x=\\evil"] {
            XCTAssertNil(Push.openURL(userInfo: ["open": open], hub: hub), open)
        }
        XCTAssertNil(Push.openURL(userInfo: [:], hub: hub), "an older hub sends no place")
        XCTAssertNil(Push.openURL(userInfo: ["open": 42], hub: hub))
        XCTAssertNil(Push.openURL(userInfo: ["open": "/m?" + String(repeating: "a", count: 300)], hub: hub))
    }

    @MainActor func testATappedPlaceIsOpenedOnce() {
        let url = URL(string: "https://hub.example.com/m?msg=7")!
        Push.open(url)
        XCTAssertEqual(Push.takePendingOpen(), url)
        XCTAssertNil(Push.takePendingOpen(), "taken once, so a later start opens the phone page")
    }

    func testAHubWithoutThePhonePageOpensItsOwnPage() {
        XCTAssertEqual(HubView.fallback(for: URL(string: "https://hub.example.com/m"), status: 404, hub: hub), hub)
    }

    func testOnlyA404OfThePhonePageFallsBack() {
        XCTAssertNil(HubView.fallback(for: URL(string: "https://hub.example.com/m"), status: 200, hub: hub))
        XCTAssertNil(HubView.fallback(for: URL(string: "https://hub.example.com/m"), status: 500, hub: hub), "a broken hub shows its error, not another page")
        XCTAssertNil(HubView.fallback(for: URL(string: "https://hub.example.com/roadmap"), status: 404, hub: hub))
        XCTAssertNil(HubView.fallback(for: URL(string: "https://other.example.com/m"), status: 404, hub: hub))
        XCTAssertNil(HubView.fallback(for: nil, status: 404, hub: hub))
    }

    /// The Mac gets the desktop page that matches the phone page (card «iPhone Handoff»).
    func testThePhonePageIsHandedOffAsItsDesktopPage() {
        let cases = [
            ("https://hub.example.com/m", "https://hub.example.com/"),
            ("https://hub.example.com/m?msg=42", "https://hub.example.com/?msg=42"),
            ("https://hub.example.com/m?tab=chat&msg=42", "https://hub.example.com/?msg=42"),
            ("https://hub.example.com/m?tab=roadmap", "https://hub.example.com/roadmap"),
            ("https://hub.example.com/m?tab=chat", "https://hub.example.com/"),
            ("https://hub.example.com/m?screen=decision%3Adc_31", "https://hub.example.com/"),
            ("https://hub.example.com/m?tab=roadmap&screen=decision%3Adc_31", "https://hub.example.com/"),
            ("https://hub.example.com/m?msg=abc", "https://hub.example.com/"),
        ]
        for (phone, desktop) in cases {
            XCTAssertEqual(HubView.handoffURL(URL(string: phone), hub: hub)?.absoluteString, desktop, phone)
        }
        XCTAssertEqual(HubView.handoffURL(URL(string: "http://localhost:3000/m?msg=7"), hub: URL(string: "http://localhost:3000/")!)?.absoluteString, "http://localhost:3000/?msg=7")
    }

    func testNothingElseIsHandedOff() {
        for url in ["https://hub.example.com/", "https://hub.example.com/roadmap", "https://other.example.com/m", "http://hub.example.com/m",
                    "https://hub.example.com:8443/m", "https://hub.example.com/m?next=/admin"] {
            XCTAssertNil(HubView.handoffURL(URL(string: url), hub: hub), url)
        }
        XCTAssertNil(HubView.handoffURL(nil, hub: hub))
    }
}

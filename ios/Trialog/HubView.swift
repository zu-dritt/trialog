import SwiftUI
import WebKit

/// The hub itself, in a web view: everything the browser page does comes along. The app adds what a
/// page can't: the token from the Keychain (handed to the page before it loads), Face ID in front of
/// it, and push. Links to other sites open in Safari.
///
/// It opens the phone page (/m). A hub older than v0.4 has none (404): the app then opens the hub's
/// own page at / instead, as it did before.
struct HubView: UIViewRepresentable {
    let account: HubAccount
    /// Whether the phone page is showing (true) or the hub's own page (false), after each page load.
    var onPhonePage: (Bool) -> Void = { _ in }

    /// The phone-first page (app/m). The desktop page stays at the hub's root.
    static let phonePath = "m"

    /// The key the hub page keeps its token under (app/page.tsx, TOKEN_KEY).
    static let tokenKey = "collabHubToken"

    func makeCoordinator() -> Coordinator { Coordinator(account: account, onPhonePage: onPhonePage) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        // The hub's chime may play without a tap first.
        config.mediaTypesRequiringUserActionForPlayback = []
        let controller = WKUserContentController()
        controller.addUserScript(WKUserScript(source: Self.tokenScript(account), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        controller.add(context.coordinator, name: "trialog")
        config.userContentController = controller

        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.allowsBackForwardNavigationGestures = true
        view.isOpaque = false
        view.backgroundColor = UIColor(red: 0.06, green: 0.07, blue: 0.08, alpha: 1)
        // The pages pad themselves by the safe-area insets (viewport-fit=cover), so the web view adds none;
        // with .automatic it added its own bottom inset, a dark band under the phone page's tab bar.
        view.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        view.isInspectable = true
        #endif
        // A tapped push opens its place (Push.open); otherwise the phone page.
        view.load(URLRequest(url: Push.takePendingOpen() ?? Self.phoneURL(account.hubURL)))
        context.coordinator.webView = view
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    /// The phone page of a hub: https://hub.example.com/m.
    static func phoneURL(_ hub: URL) -> URL { hub.appending(path: phonePath) }

    /// Whether `url` is the phone page (its path is /m, with or without a trailing slash or a query).
    static func isPhonePage(_ url: URL?) -> Bool {
        guard let path = url?.path else { return false }
        return path == "/\(phonePath)" || path == "/\(phonePath)/"
    }

    /// What to hand off to a Mac for the page now showing (card «iPhone Handoff»): the desktop page that
    /// matches the phone page, on this hub. The phone page is the wrong target on a Mac, so: a message
    /// (/m?msg=42) goes to /?msg=42, the roadmap tab to /roadmap, and anything else (a decision's own
    /// screen too: its message isn't in the address) to /. Nil, so nothing is offered, when the page is
    /// not the phone page of this hub. Never the token, which lives in the page's storage, not in its address.
    static func handoffURL(_ url: URL?, hub: URL) -> URL? {
        guard let url, isPhonePage(url), url.host == hub.host, url.scheme == hub.scheme, url.port == hub.port else { return nil }
        let query = url.query.map { "?\($0)" } ?? ""
        // The same allowlist a tapped push uses: a plain query, so nothing odd is handed to another device.
        guard let phone = Push.openURL(userInfo: ["open": "/\(phonePath)\(query)"], hub: hub) else { return nil }
        let items = URLComponents(url: phone, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        var desktop = URLComponents(url: hub, resolvingAgainstBaseURL: false)
        desktop?.path = "/"
        if let msg = value("msg"), !msg.isEmpty, msg.count <= 12, msg.allSatisfy({ $0.isASCII && $0.isNumber }) {
            desktop?.queryItems = [URLQueryItem(name: "msg", value: msg)]
        } else if value("screen") == nil, value("tab") == "roadmap" {
            desktop?.path = "/roadmap"
        }
        return desktop?.url
    }

    /// Where to go instead when the hub answers the phone page with `status`: its own page at / when
    /// it has no phone page (404, a hub older than v0.4); nil to keep what came.
    static func fallback(for url: URL?, status: Int, hub: URL) -> URL? {
        guard status == 404, isPhonePage(url), url?.host == hub.host else { return nil }
        return hub
    }

    /// Before the hub's own scripts run: put the token where the page looks for it, on the hub's own
    /// origin only. When you give the page another token (its own form, after «Switch token» or a
    /// refused one), the app keeps that one in the Keychain instead. The page dropping its token
    /// changes nothing in the Keychain: the next start hands the saved one over again.
    static func tokenScript(_ account: HubAccount) -> String {
        let origin = account.hubURL.absoluteString.hasSuffix("/") ? String(account.hubURL.absoluteString.dropLast()) : account.hubURL.absoluteString
        let json = { (s: String) -> String in
            let data = try? JSONSerialization.data(withJSONObject: [s], options: [.withoutEscapingSlashes])
            let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
            return String(text.dropFirst().dropLast())
        }
        return """
        (function () {
          if (location.origin !== \(json(origin))) return;
          var key = \(json(tokenKey));
          var saved = \(json(account.token));
          try { localStorage.setItem(key, saved); } catch (e) {}
          var set = Storage.prototype.setItem;
          Storage.prototype.setItem = function (k, v) {
            set.apply(this, arguments);
            if (this === localStorage && k === key && typeof v === 'string' && v && v !== saved) {
              saved = v;
              window.webkit.messageHandlers.trialog.postMessage({ type: 'token', token: v });
            }
          };
        })();
        """
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        let account: HubAccount
        let onPhonePage: (Bool) -> Void
        private lazy var dictation = Dictation()
        /// The page, for a tapped push that arrives while it shows.
        weak var webView: WKWebView? {
            didSet {
                // The phone page changes screens with pushState, which no navigation callback reports: watch the address.
                watching = webView?.observe(\.url, options: [.initial, .new]) { [weak self] view, _ in
                    MainActor.assumeIsolated { self?.offerHandoff(view.url) }
                }
            }
        }
        private var watching: NSKeyValueObservation?
        private var opening: NSObjectProtocol?
        /// Set once the phone page was missing, so the hub's own page is never answered with another fallback.
        private var fellBack = false
        init(account: HubAccount, onPhonePage: @escaping (Bool) -> Void) {
            self.account = account
            self.onPhonePage = onPhonePage
            super.init()
            opening = NotificationCenter.default.addObserver(forName: .trialogOpen, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.openPending() }
            }
        }

        deinit {
            if let opening { NotificationCenter.default.removeObserver(opening) }
        }

        /// Tell the system which page is open, so a Mac on the same iCloud account can pick it up in its browser.
        func offerHandoff(_ url: URL?) {
            guard let page = HubView.handoffURL(url, hub: account.hubURL) else {
                webView?.userActivity?.invalidate()
                webView?.userActivity = nil
                return
            }
            let activity = NSUserActivity(activityType: NSUserActivityTypeBrowsingWeb)
            activity.webpageURL = page
            activity.isEligibleForHandoff = true
            webView?.userActivity = activity
            activity.becomeCurrent()
        }

        /// A push was tapped while the page shows: go there. Without a page, it waits for the next one.
        func openPending() {
            guard let webView, let url = Push.takePendingOpen() else { return }
            webView.load(URLRequest(url: url))
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            // Only the hub's own page may talk to the app.
            guard message.frameInfo.isMainFrame, sameOrigin(message.frameInfo.securityOrigin),
                  let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
            if type == "token", let token = body["token"] as? String {
                let cleaned = HubAccount.cleanToken(token)
                if !cleaned.isEmpty { AccountStore.save(HubAccount(hubURL: account.hubURL, token: cleaned)) }
            }
            // The phone page's «Switch hub…» (app/m): the app confirms, forgets the hub and shows Setup.
            if type == "switchHub" {
                NotificationCenter.default.post(name: .trialogSwitchHub, object: nil)
            }
            // A light tap of the phone for an answer, a vote or a move (app/m/ui.tsx, haptic).
            if type == "haptic" {
                switch body["style"] as? String {
                case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
                case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
                default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
                }
            }
            if type == "dictate", let action = body["action"] as? String {
                if action == "stop" { return dictation.stop() }
                guard action == "start" else { return }
                // The team's names as hints for the recogniser (playground #1455), at most 30 short words.
                let words = (body["words"] as? [Any] ?? []).compactMap { $0 as? String }.filter { !$0.isEmpty && $0.count <= 40 }.prefix(30)
                dictation.start(hints: Array(words)) { [weak view = message.webView] text, final, error in
                    view?.evaluateJavaScript(Self.dictationCall(text: text, final: final, error: error))
                }
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = action.request.url else { return decisionHandler(.cancel) }
            // The hub's own pages (and the roadmap) stay in the app; everything else opens in Safari.
            if url.host == account.hubURL.host && url.scheme == account.hubURL.scheme {
                return decisionHandler(.allow)
            }
            if action.navigationType == .linkActivated || action.targetFrame == nil {
                UIApplication.shared.open(url)
                return decisionHandler(.cancel)
            }
            decisionHandler(url.scheme == "about" ? .allow : .cancel)
        }

        /// A hub without the phone page answers /m with 404: open its own page instead, once.
        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            let status = (response.response as? HTTPURLResponse)?.statusCode ?? 200
            if response.isForMainFrame, !fellBack, let instead = HubView.fallback(for: response.response.url, status: status, hub: account.hubURL) {
                fellBack = true
                decisionHandler(.cancel)
                webView.load(URLRequest(url: instead))
                return
            }
            decisionHandler(.allow)
        }

        /// After each page load: tell the screen which page shows, so it offers its own «Switch hub»
        /// only on the hub's own page (the phone page has one).
        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            onPhonePage(HubView.isPhonePage(webView.url))
        }

        /// The page's callback (app/dictation.ts, window.trialogDictation) with the words so far.
        nonisolated static func dictationCall(text: String, final: Bool, error: String?) -> String {
            let args: [Any] = [text, final, error ?? NSNull()]
            let data = (try? JSONSerialization.data(withJSONObject: args, options: [.withoutEscapingSlashes])) ?? Data("[\"\",true,null]".utf8)
            let list = String(data: data, encoding: .utf8) ?? "[\"\",true,null]"
            return "window.trialogDictation && window.trialogDictation.apply(null, \(list));"
        }

        private func sameOrigin(_ origin: WKSecurityOrigin) -> Bool {
            origin.protocol == account.hubURL.scheme && origin.host == account.hubURL.host
        }
    }
}

extension Notification.Name {
    /// The phone page's «Switch hub…» (app/m), which asks the app to confirm and forget this hub.
    static let trialogSwitchHub = Notification.Name("trialogSwitchHub")
    /// A tapped push has a place to open (Push.open).
    static let trialogOpen = Notification.Name("trialogOpen")
}

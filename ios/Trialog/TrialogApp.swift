import SwiftUI

/// Trialog on the iPhone (phase 1, playground #1036/#1037): the hub in an app, with Face ID in
/// front, the token in the Keychain, and push for what waits on you.
@main
struct TrialogApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var unlock = Unlock()
    @State private var account: HubAccount? = {
        AccountLaunch.prepareAccount()
        return AccountStore.load()
    }()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Group {
                if let account {
                    if unlock.unlocked {
                        HubScreen(account: account, onSwitchHub: { switchHub(from: account) })
                    } else {
                        LockedView(unlock: unlock).onAppear { unlock.ask() }
                    }
                } else {
                    SetupView { new in self.account = new }
                }
            }
            .preferredColorScheme(.dark)
            .onChange(of: phase) { _, now in
                if now == .background { unlock.background() }
                if now == .active, account != nil { unlock.foreground() }
            }
        }
    }

    /// Forget this hub and its token, and show Setup again (empty fields). Best-effort: ask the
    /// old hub to stop sending pushes to this phone.
    private func switchHub(from account: HubAccount) {
        Push.unregister(from: account)
        AccountStore.clear()
        self.account = nil
    }
}

/// The hub in the app. On the phone page (/m), «Switch hub…» is the page's own button (Needs me),
/// which asks the app through the bridge, so nothing native covers its tab bar. On the hub's own page
/// (a hub without /m, or a link to it) a small native switch-hub control stays in the bottom-leading
/// safe-area band, as before.
struct HubScreen: View {
    let account: HubAccount
    var onSwitchHub: () -> Void
    @State private var confirmSwitch = false
    /// Whether the phone page has loaded. False until it has: a hub that can't be reached shows no page
    /// at all, and its native «Switch hub» must stay, or there is no way out.
    @State private var onPhonePage = false

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            HubView(account: account, onPhonePage: { onPhonePage = $0 })
                .ignoresSafeArea(edges: .bottom)
                .background(Color(red: 0.06, green: 0.07, blue: 0.08))
                .onAppear { Push.start() }
            if !onPhonePage {
                Menu {
                    Button("Switch hub…", systemImage: "arrow.left.arrow.right") {
                        confirmSwitch = true
                    }
                } label: {
                    Image(systemName: "arrow.left.arrow.right.circle.fill")
                        .font(.system(size: 20))
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(.white.opacity(0.95), Color.black.opacity(0.45))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityIdentifier("hub-menu")
                .accessibilityLabel("Hub menu")
                .padding(.leading, 6)
                .padding(.bottom, 8)
                .ignoresSafeArea(edges: .bottom)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .trialogSwitchHub)) { _ in confirmSwitch = true }
        .confirmationDialog(leaveTitle, isPresented: $confirmSwitch, titleVisibility: .visible) {
            Button("Switch hub", role: .destructive, action: onSwitchHub)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This phone will forget this hub and its token. You'll enter a new address and token.")
        }
    }

    /// The host only, e.g. «Leave trialog-demo.vercel.app?», so it's clear which hub this phone leaves.
    private var leaveTitle: String {
        "Leave \(account.hubURL.host ?? account.hubURL.absoluteString)?"
    }
}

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

/// The hub page. «Switch hub…» is a button on the phone page that asks the app (HubView, «switchHub»);
/// the app confirms, forgets the hub and shows Setup.
struct HubScreen: View {
    let account: HubAccount
    var onSwitchHub: () -> Void
    @State private var confirmSwitch = false

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            HubView(account: account)
                .ignoresSafeArea(edges: .bottom)
                .background(Color(red: 0.06, green: 0.07, blue: 0.08))
                .onAppear { Push.start() }
        }
        // The phone page (app/m) has «Switch hub…» itself, so no native button covers its tab bar.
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

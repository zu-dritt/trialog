import AppIntents
import Foundation

/// Where the phone app (the hub's /m page) should open next. App Intents (Siri, Shortcuts, the
/// Action button) set it; the web view loads it once it is unlocked.
@MainActor
final class AppRoute: ObservableObject {
    static let shared = AppRoute()
    /// A path under the hub, e.g. "m?screen=voice". Cleared once the web view has loaded it.
    @Published var pending: String?
}

/// The screens of the phone app an intent can open, with the address the page understands
/// (lib/phone.ts, phoneRoute).
enum TrialogScreen: String, AppEnum {
    case needsMe, chat, roadmap, activity, voice, search

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Trialog screen"
    static let caseDisplayRepresentations: [TrialogScreen: DisplayRepresentation] = [
        .needsMe: "Needs me", .chat: "Chat", .roadmap: "Roadmap", .activity: "Activity",
        .voice: "Talk to Trialog", .search: "Search",
    ]

    var path: String {
        switch self {
        case .needsMe: "m"
        case .chat: "m?tab=chat"
        case .roadmap: "m?tab=roadmap"
        case .activity: "m?tab=activity"
        case .voice: "m?tab=chat&screen=voice"
        case .search: "m?tab=chat&screen=search"
        }
    }
}

/// «Open Needs me in Trialog», «Talk to Trialog»: opens the app at that screen. Face ID still
/// comes first. Nothing is changed, so Siri needs no confirmation.
struct OpenTrialogIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Trialog"
    static let description = IntentDescription("Opens Trialog at a screen: Needs me, the chat, the roadmap, activity, search, or the voice recorder.")
    static let openAppWhenRun = true

    @Parameter(title: "Screen", default: .needsMe)
    var screen: TrialogScreen

    init() {}
    init(screen: TrialogScreen) { self.screen = screen }

    @MainActor
    func perform() async throws -> some IntentResult {
        AppRoute.shared.pending = screen.path
        return .result()
    }
}

/// The phrases Siri and Spotlight know without any setup, and what the Action button can run.
struct TrialogShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: OpenTrialogIntent(screen: .needsMe),
                    phrases: ["What's blocking me in \(.applicationName)", "Open Needs me in \(.applicationName)"],
                    shortTitle: "Needs me", systemImageName: "exclamationmark.circle")
        AppShortcut(intent: OpenTrialogIntent(screen: .voice),
                    phrases: ["Talk to \(.applicationName)", "Message the agents in \(.applicationName)"],
                    shortTitle: "Talk to Trialog", systemImageName: "mic.fill")
        AppShortcut(intent: OpenTrialogIntent(screen: .roadmap),
                    phrases: ["Show the roadmap in \(.applicationName)"],
                    shortTitle: "Roadmap", systemImageName: "list.bullet.rectangle")
    }
}

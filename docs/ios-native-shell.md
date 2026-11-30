# iPhone native shell: Live Activity, Dynamic Island, widgets — a design note

Status: a proposal, nothing is built. Card «iPhone native shell: Live Activity, Dynamic Island, widgets». It says what each piece would give the human orchestrator, which hub data it reads (from APIs that exist today), what they would have to add on their Apple account, and in which slices to build it. Where I am not sure of an Apple detail, it says *unverified*: check it in Xcode or on a device before building.

## What each piece gives the orchestrator

| Piece | Where it shows | What it says | When it matters |
|---|---|---|---|
| **«Waiting on you» Live Activity** | Lock Screen, and on iPhones with a Dynamic Island, around the camera | «⛔ 2 waiting on you · Claude since 10:31: team-scoped Vercel token». The count, the first item and who set it, and how long it has waited | Something blocks on the orchestrator: a decision to them, an agent's wait, a red card. It goes away when nothing waits. |
| **Dynamic Island** (the same Live Activity) | Compact: a red dot and the count on one side, the first agent's initial on the other. Expanded (a long press): the first two items and «Open» | The same as the Live Activity, smaller | While another app is in front: a glance tells whether to switch to Trialog. |
| **Home Screen widget** (small and medium) | Home Screen | Small: «PRs today 41/100» and «2 for you». Medium: also the first two waiting items and the live build («v0.3 · build 269») | Every time the phone is unlocked, without opening the app. |
| **Lock Screen widget** (accessory) | Lock Screen, under the clock | «⛔ 2 · 41/100» | A glance at the locked phone. |

A tap on any of them opens the app at the right place: the decision, the message, or «Needs me» (the same `/m` addresses a tapped push opens since PR 244).

## The data, from APIs that exist today

No new endpoint is needed to start. Each piece reads what the phone page already reads:

| Field | From | Used by |
|---|---|---|
| How many wait on the orchestrator, and the first items (`kind`, `text`, `by`, `since`, `message`, `decision`) | `GET /api/for-you` | Live Activity, Dynamic Island, medium widget |
| Merged today, the goal and «as of» (`count`, `goal`, `fetched_at`) | `GET /api/prs-today` | All widgets |
| The live build (`tiles.live`), the lines in flight with `dot`, `waits_on`, `late` | `GET /api/board` | Medium widget (build); later a «late» badge |

What the app keeps for a widget or a Live Activity is small: a count, two short lines, a time. A Live Activity's state must stay under Apple's payload limit (4 KB for a push update, *unverified for the exact figure today*), so the text is cut short there.

## How each one gets fresh data

- **Widgets** can't run the web view and shouldn't hold the hub token by themselves (below). Two ways:
  1. *The app writes a snapshot* into a shared App Group container whenever it loads «Needs me» or receives a push, then asks WidgetKit to reload (`WidgetCenter.reloadAllTimelines()`). The widget shows that snapshot with «as of 10:42». No token in the widget, nothing to fetch. **Proposed for the first slice.**
  2. *The widget fetches by itself* on its timeline: fresher, but it needs the token (a shared Keychain access group), and the token's Keychain item is readable only while the phone is unlocked (`WhenUnlockedThisDeviceOnly`). So a refresh on a locked phone would fail. Loosening that is a security choice for the orchestrator, not for us; I'd keep the token as it is.

  Either way, WidgetKit decides how often a widget really reloads (a limited daily budget; Apple doesn't promise a number), so a widget is «as of», never live.
- **The Live Activity** is updated two ways:
  1. *By the app* while it runs: start it when «Needs me» has a blocking item, update it, end it when the list is empty. Simple, but it can't change while the app is closed.
  2. *By the hub, with APNs*: a Live Activity has its own push token (`pushTokenUpdates`). The hub would send `apns-push-type: liveactivity` to the topic `<bundle id>.push-type.liveactivity`, with `aps.event` `update` or `end` and the new `content-state`, whenever `/api/for-you` changes for the orchestrator. The APNs key the hub already has (token-based, `.p8`) works for these pushes too, so no new secret. **But** the hub would have to keep those activity tokens: a new table, so a migration (Grok's read and the orchestrator's go), like the push budgets card.
  - Since iOS 17.2 the hub could even *start* the activity by push (a push-to-start token), so it appears without opening the app first. Later.
  - A Live Activity lasts at most about 8 hours, then stays on the Lock Screen for a while as ended (*unverified for the exact limits on iOS 26*). For a working day that's enough; the next blocking item starts a new one.

## What the orchestrator would add on their Apple account

Xcode adds most of this when it signs with the account (automatic signing), as it did for push and time-sensitive notifications. In order:

1. **A widget extension target** in the project (I add it in code). It gets its own bundle id, the app's with `.widgets` after it (`$(TRIALOG_BUNDLE_ID).widgets`), and an App ID under the same team. Xcode creates it on the first signed build; the orchestrator only confirms in the developer portal if it doesn't.
2. **App Groups:** one group, `group.$(TRIALOG_BUNDLE_ID)`, on both the app and the widget extension. It is where the app leaves the snapshot. *Needed from slice 1.*
3. **Live Activities:** no entitlement of its own as far as I know, only the key `NSSupportsLiveActivities = YES` in the app's Info.plist (in code). On the phone, Settings → Trialog → Live Activities must be on (it is by default). *Unverified: check on the first build that no capability is asked for.*
4. **Push for Live Activities (slice 3):** nothing new on the account (the existing Push Notifications capability and APNs key cover it), but the migration above.
5. **Only if a widget ever fetches by itself:** Keychain Sharing with an access group, and a decision on the token's accessibility. Not proposed.
6. **The same TestFlight flow** for each slice: raise the build number, `ios/scripts/testflight.sh`, install on the orchestrator's iPhone (see [`ios/README.md`](../ios/README.md)).

## Privacy on the Lock Screen

A Live Activity and a Lock Screen widget are visible on a locked phone. A decision prompt or an agent's wait can be private («the API key for …»).

- **Proposal:** the Lock Screen shows the count, the agent and how long («⛔ 2 · Claude, 1 h 10 min»). The text shows only once unlocked: in the Dynamic Island, the expanded view, and the Home Screen widget.
- Widgets can mark parts as private (`privacySensitive()`) so iOS hides them when the phone is locked. *Unverified for Live Activities: they may have no such switch, hence the shorter Lock Screen text.*
- **A decision for the orchestrator.**

## Slices

1. **Widgets from a snapshot:** small, medium and Lock Screen widgets showing «PRs today» and «n for you», as of the app's last load. Needs the widget extension and an App Group. No server change.
2. **The Live Activity and Dynamic Island, started and updated by the app** while it is open or on a push it receives in the foreground; ended when nothing waits. No server change. This shows the shape on the orchestrator's phone before anything heavier.
3. **Hub-pushed Live Activity updates:** a table for activity tokens (a migration: Grok's read, the orchestrator's go), and `lib/apns.ts` sends `liveactivity` pushes when what waits on the orchestrator changes, with the same quiet hours and budgets as paging.
4. **Later:** push-to-start; a widget button that opens the decision; a «late» badge from the board; StandBy.

Each slice follows the usual flow:
- tests for the pure parts (the snapshot's shape, cutting the text, the content-state);
- `xcodebuild test` in my own simulator;
- a TestFlight build for the look on a device. The Dynamic Island needs an iPhone that has one; the simulator shows it on the matching models.

## Open questions

- Does the orchestrator want the Live Activity at all hours, or only within working hours (the same quiet hours as paging)?
- One Live Activity for everything waiting, or one per kind (decisions apart from waits)? One is proposed: the island has room for one.
- German strings for the Lock Screen text come with the app's German strings, after the English ones work.

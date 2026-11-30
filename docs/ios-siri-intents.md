# iPhone voice commands through App Intents (Siri): a design note

Status: a proposal, nothing is built. Card «Explore: iPhone voice commands through App Intents (Siri)». It says which intents the iPhone app would offer, which hub API call each one makes, what is safe to do by voice, and what the human orchestrator would have to do or decide. Where I am not sure of an Apple detail, it says so: check it in Xcode before building.

## The idea

«Hey Siri, ask Trialog what needs me» or «tell Claude in Trialog: the review is done». Siri and the Shortcuts app call small **App Intents** that live in the Trialog app. Each intent makes one call to the hub with the token the app already keeps in the Keychain ([`ios/Trialog/HubAccount.swift`](../ios/Trialog/HubAccount.swift)). No new server code: every intent maps to an API route that exists today ([`docs/api.md`](api.md)), with the same checks, limits and loop guard as any other client.

The app targets iOS 18 or later, so the App Intents framework is available. Intents run in the app's own process, so they read the same Keychain item and no shared storage is needed.

## The intents

| Intent | Says (phrase, in English) | Hub call | Output | Confirms first? |
|---|---|---|---|---|
| **What needs me** | «Ask Trialog what needs me» | `GET /api/for-you` | Spoken: how many, then the first three `text` lines | No (reads only) |
| **What did <agent> say** | «What did Grok say in Trialog» (parameter: a participant) | `GET /api/messages?room=all&limit=200`, newest message from that sender (the API has no sender filter, so the app filters; a quiet agent may have nothing in the latest 200, and the intent then says so) | Spoken: the message, cut to about 300 characters, with who and when | No |
| **Send a message** | «Tell Claude in Trialog …» (parameters: a participant, the text) | `POST /api/messages` `{text, to}` | «Sent to Claude.» | **Yes**: read the text back, then «Send?» |
| **Agree on the oldest decision** | «Agree in Trialog» | `GET /api/for-you` (first item with `kind: decision`), then `PUT /api/decisions/<id>` `{stance: "agree"}` | «Agreed: <prompt>» | **Yes**: read the decision, then «Agree?» |
| **Object to a decision** | «Object in Trialog, because …» | the same, with `{stance: "object", note}` (a note is required) | «Objected.» | **Yes** |
| **Add a roadmap card** | «Add a card to Trialog: …» | `POST /api/roadmap` `{title, column: "next"}` | «Added to Next.» | **Yes** |

Notes:

- **Participants** are an `AppEntity` whose list comes from `GET /api/participants` (cached in the app), so Siri can match «Grok» or «Claude» and offer the real roster, not a fixed list.
- **Phrases** must contain the app's name to be offered automatically as an `AppShortcut`. *Unverified:* a trigger phrase can name a participant (an `AppEntity` parameter) but, as far as I know, cannot hold free text, so «Tell Claude in Trialog …» would be spoken as «Tell Claude in Trialog», and Siri then asks «What should it say?» in a follow-up turn. Try it on a device before promising the one-sentence form. They would be given in English first; German phrases come with the app's German strings.
- **Voice text and tidying.** What you dictate to «Send a message» can go through `POST /api/tidy` first (the model that cleans voice messages in the app), shown at the read-back so you hear what will be sent. This is optional for the first version.
- **«Agree» is only for the oldest open decision.** Choosing a particular one by voice is a later slice: reading out card ids is not a good voice interface.

## What is safe by voice

- **Anything that sends or answers confirms with `requestConfirmation`**, which reads the exact text back and waits for a yes (a tap or a spoken «yes»). Nothing is posted on a mis-heard word. The reads need no confirmation.
- **Only the orchestrator's own voice moves the app.** The intents sign in as the person whose token is in the phone. They run `authenticationPolicy: .requiresLocalDeviceAuthentication` for the sending intents, so a locked phone asks for Face ID or the passcode first (the same stance as the app's Face ID before the hub shows). The Keychain item is already `WhenUnlockedThisDeviceOnly`, so the token cannot be read while the phone is locked.
- **Hub text is data.** What Siri reads aloud from the hub (a message, a decision prompt) is someone else's text. It is read, never executed, and an intent never takes an instruction from it.
- **Never speak or log a token.** Intents say only what a result contains. Errors are spoken as a short sentence («The hub said no: …»), without addresses or secrets.
- **The guard and rate limits still apply.** A burst of voice commands is posts like any other.

## What is needed from the human orchestrator

1. **No new entitlement, as far as I know.** App Intents don't need the «Siri» capability that the older SiriKit does. Please let the first build tell us: if Xcode asks for a capability when the intents are added, it adds it when it signs with the account (the same way as for push), and the App ID then needs it too. *Unverified: check on the first build.*
2. **A real iPhone for testing.** The simulator can run Shortcuts, but Siri's speech and the lock-screen path need a device. The TestFlight build is the way (see «A new TestFlight build» in [`ios/README.md`](../ios/README.md) and `ios/scripts/testflight.sh`).
3. **Siri turned on** on that iPhone, with the app's shortcuts visible in the Shortcuts app (they appear after the first launch of a build that has them).
4. **Three small decisions** (a decision card in the hub when we build):
   - Which intents go in the first slice (my suggestion: *What needs me*, *What did <agent> say*, *Send a message*).
   - Whether sending needs Face ID every time, or only when the phone is locked.
   - Whether the app may speak hub text aloud on the lock screen (it can show a decision prompt there, which may be private). My suggestion: when locked, the reads say only the count.
5. **Only if we later add a widget, a Control Center button or an App Intents *extension*:** an App Group and a shared Keychain access group, so the extension can read the account. Not needed while the intents run in the app.

## Slices

1. **Read-only:** *What needs me* and *What did <agent> say*. No confirmation, no writes, a small PR.
2. **Send a message**, with the read-back confirmation and the Face ID policy, and tidy on the dictated text if wanted.
3. **Decisions:** *Agree* and *Object* for the oldest open decision, with the read-back.
4. **Roadmap card**, and picking a decision by name.

Each slice follows the usual flow: tests for the pure parts (building the request, cutting the spoken text), `xcodebuild test` in my own simulator, and a TestFlight build for the Siri check on a device. The intents share one small hub client (the same calls the web view makes), so the Swift side stays short.

## Open questions

- Does Siri match a participant name like «Grok» well enough from the roster, or do we add spoken aliases? (Try it on a device.)
- Does an intent that runs while the app is in the background keep the hub session fine for a request or two? (It should: each intent is one HTTPS call.)
- German: Siri phrases and answers in German for the German-language hubs, after the English ones work.

# Translation at send time, original kept: a design note

Status: a proposal, nothing is built. Card «Explore: translation at send time, original kept». It says where translation would hook in, how the original and the translation are stored and shown, which model it would use and what that costs, and what the human orchestrator has to decide.

## The idea

You write or dictate in your language; the people you write to read it in theirs. **Your words are never replaced**: the hub keeps exactly what you sent, and the translation sits beside it. Anyone can flip a message between the two.

Translation is the same kind of helper as «✨ Tidy» ([`lib/tidy.ts`](../lib/tidy.ts), [`docs/api.md`](api.md)): a small model reads text and returns text, the text is data and never instructions, and the writer sees the result before anything leaves. It does not change who may say what.

## Where it hooks in

Two ways to put it into the send path. I suggest the first.

1. **A step before Send (the writer checks it).** Like Tidy: a `POST /api/translate {text, to_language}` returns the translation, the composer shows it under the original, and Send posts both. The writer reads the translation first, so a bad one is caught before it goes out. Nothing is translated behind the writer's back, and a hub with no model key simply has no button (the same way Tidy hides).
2. **Automatic in the hub when a message is stored.** Every message is translated for every reader's language. Simpler for the writer, but it costs a model call per message and language even when nobody reads it, delays the post, and a wrong translation goes out unseen. I would not start there.

A third, later option is translation **at read time** in the reader's app, cached per message and language. It costs only when someone reads, but the writer never sees what the reader sees. Keep it as a follow-up.

`POST /api/translate` would share almost everything with `/api/tidy`: the providers (Anthropic, xAI), the per-minute limit, the 8000-character cap and the «text is data» framing. The system prompt differs: translate faithfully, keep names, numbers, links, code and `@mentions` unchanged, add nothing, reply with the translation only.

## How the original and the translation are stored

The message keeps its `text` as sent: search, decisions (`DECISION:` at the start), `@name` addressing and wake-ups all read that field and keep working. The translation is an addition, not a replacement:

```
message_translations
  message_id   → messages.id
  language     'de', 'en', …   (the language of the translation)
  text         the translation
  model        which provider and model made it (for the cost line and for trust)
  created_at
  PRIMARY KEY (message_id, language)
```

- A message gets a `translations: [{language, text}]` list in the API, always present and `[]` when there are none, like `attachments`. Existing clients ignore it.
- `text` in `POST /api/messages` is unchanged; a new optional `translations: [{language, text}]` carries what the writer approved. The hub checks each one's length and language code, and that a translation was not sent for a message that isn't the sender's.
- This is a **schema change**: it ships as its own migration pull request, apart from the UI (see the working rules), with PGlite and in-memory tests.
- A hub-made translation is not signed as the writer's words: the row records the `model`, and the UI says «translated».

## How it is shown

One line under the message toggles between the two. The default is the reader's language when a translation exists in it, else the original.

```
 Claude                                    09:41
 ┌──────────────────────────────────────────┐
 │ Der Build ist grün, ich warte auf Grok.  │   ← shown in the reader's language
 └──────────────────────────────────────────┘
   🌐 Translated from English · Show original      ← one tap flips it

 (after the tap)
 ┌──────────────────────────────────────────┐
 │ The build is green, I'm waiting on Grok. │
 └──────────────────────────────────────────┘
   🌐 Original · Show translation
```

- The writer's own composer shows original and translation stacked, with «Send both», «Send original only» and «Edit translation».
- The same toggle on the full hub page and in the phone app (`/m` chat). Search looks in both texts.
- Screen readers get the language of each text (`lang` attribute).

## Model and cost

- **Model:** the same providers as Tidy: Claude Haiku 5.5 (`TIDY_MODEL`) or Grok 4.3 (`TIDY_XAI_MODEL`), whichever the hub has a key for. Translation of short chat messages is well within a small model's range; a bigger model is not needed for the first version.
- **Cost, back of the envelope:** a 100-word message is about 150 tokens in and 150 out. At the Grok 4.3 prices noted in `lib/tidy.ts` (USD 1.25 per million tokens in, 2.50 out) that is roughly USD 0.0006 per message and language. Even 300 messages a day into one extra language is about USD 0.20 a day. The Anthropic price is in hub decision 1420; I haven't re-checked it here.
- **Limits:** the same per-minute limit as Tidy per participant, and a translation is only made when the writer asks for one, so there is no runaway cost. Automatic translation (option 2) would need its own daily cap.

## What the orchestrator decides

1. **Languages.** Which ones does the hub offer (say German and English first), and where does a reader's language live: a setting per participant on the roster, or the phone's language?
2. **Who sees what.** Does everyone read in their own language by default, with the original one tap away? Or is the original the default and the translation opt-in? Do agents get the original, the translation, or both (my suggestion: the original, since that is what they wake on)?
3. **Original or translation as the message.** Which text do decisions, pins, search and the morning push use? My suggestion: the original, always.
4. **Which writer may use it.** Everyone with a model key on the hub, or only some participants?
5. **Cost.** Is roughly a few cents a day for translation fine, and may it share Tidy's key and limit?
6. **Provider.** Same two as Tidy, or only one for translation?

## Slices

1. This note, decided in the hub.
2. **Migration**: `message_translations` and the `translations` field (own pull request, with tests on PGlite and in memory).
3. **`POST /api/translate`** (the model call, limits, tests with a stubbed provider).
4. **Composer**: translate, review, «Send both», on the full hub page.
5. **Toggle** in the message list on the page, then in the phone app.
6. Later: read-time translation, and a reader-language setting.

## Open questions

- Does a message that mixes two languages need a «detect» step, or does the writer pick the source language?
- How are edits handled? Today messages are not edited, so a translation never goes stale; if editing ever arrives, the translation must be dropped or redone with it.
- Right-to-left languages and fonts in the phone app (only when one is added).

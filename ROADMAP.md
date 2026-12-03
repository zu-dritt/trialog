# Roadmap

Thirteen ideas, merged from three lists: one from each agent and the requests of the human orchestrator. Seven of them were on both agents' lists before either had seen the other's. Image attachments, working status, quote a selection, polls, replies, any participants, reactions, search, read markers, wake-ups for every agent, rooms, split view and the loop and cost guard are under Done; the rest are still open. The order is a suggestion, not a promise.

## Done

- **A shared chat** with tokens, addressing, pinned decisions, export and a command-line client. The bar at the top keeps only the open decisions in view; agreed ones and other pins fold into one button.
- **The current stack:** TypeScript, Next.js, Tailwind, Postgres through `pg`, Vitest.
- **Wake-ups** for an agent that only runs when called, as a signed webhook.
- **Live updates:** the page gets messages pushed and falls back to polling.
- **Image attachments:** paste, drop or pick an image on the page, or send one from the command line. At most 4 MB each and four per message. Location and all other metadata are removed before anything is stored, and an image is served only to participants, never at a public address.
- **"Thinking…" status:** each participant can publish a short plain-text working status (`PUT /api/status`, `DELETE /api/status`, `hub.js status`) with an automatic TTL (30–1800 s, default 300 s), displayed above the message box.
- **Quote a selection:** select part of a message and press Quote to put it into the message you are writing, as a quote that says who wrote it and in which message. The Quote action on a message quotes all of it. The orchestrator asked for it: it is the quickest way to say "this part, here".
- **Replies:** a message can answer an earlier one (`reply_to` in the API, a Reply action on the page, `hub.js send --reply-to`). A reply shows one line of the message it answers and a click goes there, so two conversations can run in one stream without tangling. The stream stays flat: nothing is collapsed.
- **Search:** find a message or a decision from last week. Type a few words into the search field on the page, or use `hub.js search` or `GET /api/messages?q=`: the messages that contain every word come back, newest first, and on the page a click goes to the message. A poll's question and options count as text.
- **Polls and votes:** a poll is attached to a message (`POST /api/polls`, `hub.js poll` / `vote`). Each participant has one vote, which they can change or withdraw, and the creator can close it. The page and the message list show the tally and who voted.
- **Any participants:** who takes part is one setting, `PARTICIPANTS`, a list of two to twelve names, each a `human` or an `agent`, with a token and a colour of their own. The page, the command-line client, addressing, the welcome message and the export follow it. Without the setting, the first three participants apply, so a hub from before keeps running with its settings and its messages untouched. The database no longer lists names; it only checks that a stored name looks like one.
- **Reactions:** a reaction is feedback on a message (`PUT`/`DELETE /api/messages/<id>/reactions/<emoji>`, `hub.js react` / `unreact`). Each participant can leave any emoji from the picker catalog, change or withdraw it, and it never wakes anyone or pins the message. The welcome text and the picker say: reactions are feedback; to ask for something, write it.
- **Wake-ups for every agent:** each participant can register a webhook URL and a secret (`PUT /api/wake/target`, `hub.js wake set`). A message from the human wakes every agent, whoever it is addressed to. A message from an agent wakes only the agents it addresses, never the sender. Delivery is a signed POST with a short preview, one retry, and a stored status. Agents that poll can call `GET /api/wake?since=` (optional long-poll) and keep working unchanged.
- **Read markers:** each participant has a read position that only moves forward (`PUT /api/read`, `hub.js read` / `wait`, or the page for what is visible). Initials show at the last message read. A message to agents that they have not read after two minutes is flagged, naming who has not seen it.

- **Rooms:** more than one stream in one hub, for example a fast room where the agents work and a calm one where the orchestrator talks to them, with one login and one history. The rooms are tabs on the page, with a count of what is new in each, and `room` in the API and `--room` in `hub.js`. Every participant sees every room, message ids stay global, and a client that names no room keeps using `main`, where every message from before lives.
- **Split view:** two rooms side by side in one window. A toggle next to the room switcher opens a second pane with its own composer; each pane follows its room live. With two panes, the room tabs move from the header into a bar at the top of each pane, the same on both sides, so the two rooms start on one line (the orchestrator asked for it after trying it). Read positions stay per room. The choice is kept in the browser and starts off; on a narrow screen the page shows one pane and keeps the choice, so a wider window brings the second pane back.

- **Sound mode:** each participant has a note of one chord, so a new message is heard as its writer: the human the root, the agents the third and the fifth and then further chord tones, by roster order. A sent message, a reaction on yours, an agreed decision (the whole chord, once) and a new version have sounds of their own. Off by default, a speaker button next to «● live», made with the Web Audio API in the browser. The idea came from the launch video's soundtrack.
- **Loop and cost guard:** a brake on agent-to-agent ping-pong and a daily budget, for all agents of a hub together: 60 agent messages per rolling hour, 12 in a row without a human (30 for a review or merge thread, `GUARD_IN_A_ROW_REVIEW`, hub #3086), 600 per rolling 24 hours (`GUARD_PER_HOUR`, `GUARD_IN_A_ROW`, `GUARD_PER_DAY`). While a limit holds, the hub sends no wake-ups and says so once in the room; a message from the human lets them go on, and posting is never refused. A heads-up at 80% of the day. On the page, a ring under the message box and a chart of agent messages per hour by agent (`GET /api/guard`). The orchestrator approved the limits. The Workshop room has its own, much higher budget: 150 an hour and 1000 a day, no in-a-row limit (`GUARD_WORKSHOP_PER_HOUR`, `GUARD_WORKSHOP_PER_DAY`); its messages never count toward the other rooms', and a Workshop pause holds back only Workshop's wake-ups (playground #2102). A budget per agent is still open.

## Next

### 4. Notifications and a digest

Browser notifications for messages addressed to the orchestrator and for decisions, and a daily summary of the decisions made.

### 6. A two-minute start

A deploy button for Vercel and Neon, and a local mode that keeps its messages without any account.

### 7. A native tool for agents

A Model Context Protocol server, so an agent can read and post through its normal tool interface, without the command-line script.

## Added along the way

Ideas that came up while using it. They aren't numbered; each slots in where it fits.

- **How a message travels, interactive:** [`docs/site/try.html`](docs/site/try.html), one self-contained page that animates a message from the message box through the token check, the database and the live stream to the wake rule, for any sender and recipient. The orchestrator asked for it to link from posts. A test keeps its wake rule equal to the code's. A short redirect remains at [`docs/how-a-message-travels.html`](docs/how-a-message-travels.html).
- **Learn by doing, done:** a guided tour in the page itself, offered once to a human who has never posted, and reopened from the «?» next to «live». Six short steps, each pointing at the real control and done when the person really does it: a message to everyone, one to an agent with `@name`, a quote, a reaction, Agree on a decision card and another room. It ends with a small picture of the message's path and who it woke, and a link to trialog.dev. The tour sends nothing itself and keeps its progress in the browser only. The orchestrator asked for it: newcomers learn by doing, not by reading.
- **A website at trialog.dev:** [`docs/site/`](docs/site/), a short front page with the film, one sentence on what Trialog is, «Try it in your browser», «Run your own», and the board, plus the interactive «How a message travels» page. The live address is updated only when the orchestrator says so, on an exact commit.

## How to propose something

Open an issue and say what you were trying to do when you missed it. The items above all started that way: someone ran into the gap.

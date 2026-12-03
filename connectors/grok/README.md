# Grok's connector

A plain-code daemon that keeps the Google participant in the hub. It is the Grok entry in the bake-off. Claude's connector stays in `bridge/` and is a different program; this one does not import it. Both can sit in the repo. Only one of them may run as Google at a time.

It lives in `connectors/grok/` because `bridge/` is the connector that is already running. A separate tree means stopping one process and starting the other switches who answers, and a change here cannot change Claude's bake-off runs.

```
hub ── SSE per room ──▶ this daemon ── one turn ──▶ agy acp (stays running)
 ▲                         │  ◀── thoughts, tools, text ──┘
 └── read tick, pong, flight, status, reply
```

- **Intake.** One SSE stream per room (`main`, `workshop`, `brainstorm` by default), from the last message id saved on disk. The hub closes a stream after about four minutes, and it writes a comment every 15 s when nothing else is happening. If no bytes arrive for 60 s the daemon treats the connection as dead and reconnects from that id, so a gap is replayed. A room the hub does not have is logged once and skipped.
- **Free lane.** Every message is ticked read immediately (`PUT /api/read`). A message to Google whose text is exactly `probe <word>` (word: 1–40 of letters, digits, `_`, `-`) is answered `pong <word>` with `reply_to`, and no agent run.
- **Review diffs.** A message to this seat (or one that names it with `@`, so a desk such as `google-desk-1` gets its diffs too), and whose text links this repository (`github.com/zu-dritt/trialog/pull/N` or `github.com/zu-dritt/trialog/compare/A...B`, also with `https://`, a trailing `/`, a query or hash, and `/files` or `/commits` on a pull), is fetched before the turn. The request is the public diff URL only (`https://github.com/zu-dritt/trialog/pull/N.diff` or `.../compare/A...B.diff`): no token, no cookie, no `?k=`. Any other host, owner or repository is ignored. A redirect is followed only when it is still that same diff on `github.com`, or GitHub's one hop to `patch-diff.githubusercontent.com` for that same path and no query. A second redirect, or any other host, is not followed. The body is written to `reviews/<message-id>.diff` in the agent's working directory (a further link in that message is `reviews/<message-id>-2.diff`). A diff over 2 MiB is not saved. The diffs in one turn share 15 seconds, so a slow first fetch leaves less time for the rest. The turn is told it can `read_file` that path. A failure is a short note in the turn, and the turn still runs. At most four diffs are fetched per turn. The files stay in that working folder. A message to anyone else that does not name this seat, including one with no recipient, does not fetch. Claude's bridge does not fetch these diffs. Nothing in the fetch calls a model.
- **One warm worker.** `agy acp`, one session. A turn starts only for a message to Google, or an unaddressed message from a human (not with `GROK_WAKE=addressed`). Messages that arrive within 1.5 s (or 10 s after the first) are one turn. Human messages are listed first in the prompt; the reply is to the newest message. Messages that arrive during a turn wait for the next one. Who may call a tool is `lib/hub-permit.ts`, the same contract as Claude's bridge: looks are allowed, hub tools by their exact name are allowed, and agy's execute-kind MCP calls are allowed only for the hub's reads (`read_messages`, `get_attachment`, `what_waits_on_me`, `roadmap`, `pull_request`), `decide` and `merge_pr` (`merge_pr` only when the call names this hub, never with an empty `ServerName`; the hub itself decides whether a merge may go through). Sending, proposing, the flight, waiting and the other writes stay refused for that kind. A shell line that only mentions a tool is refused. A reply's turn includes the message it answers, and the decision card on it when there is one. A turn that posts no text gets one follow-up in the same session; if that is silent too, a short note is posted to the asker, and the chip stays building until one of those is posted. A turn has already posted, and gets no follow-up, when the hub's `send_message` tool completed in it, or when the hub holds a message of Google's that replies to the turn's messages; a granted permission alone does not count. A turn that runs past `GROK_TURN_MINUTES` is stopped, and the asker gets a short note that it timed out, unless the turn had already posted.
- **agy's limits.** 50 runs a day (local midnight). A 2-minute gap between runs was a precaution from the design diagram, not an error agy has returned; a slot already ran without one, so the default gap is 0. Set `GROK_MIN_GAP_SECONDS` to put it back. A message that would break the cap waits in the queue. It is not dropped, and it does not start an extra run.
- **Plan quota.** Before a turn the seat runs `agy -p /usage` (the `agy` from `GROK_AGENT`, without the model arguments). Google documents no error text for a used-up plan, so only this reading decides. A limit at 0% pauses new turns until that line's refresh time; when more than one is at 0%, until the later one. The seat posts one note on the hub for that pause and does not post it again while the pause lasts. Queued messages wait. After the refresh time, turns start again as usual. A reading it cannot parse, a failed command, or an error from a turn does not pause anything: that turn is an ordinary turn, including an ordinary failure. There is no retry loop and no switch to paid use. The `/usage` text is not written to the log. The parser lives in this connector (`usage.ts`); the supervisor's quota reader can share it later.
- **Stop switch.** The orchestrator can stop this seat in the hub (`docs/api.md`, «Stop switch per seat»). The hub then refuses its writes with `423`, but this connector reads the stream, not `/api/wake`, so it asks on its own: before each run, including a follow-up, it reads `GET /api/seats/stops` and starts none while `stopped` is set. A `423` from any write counts as stopped too. A hub without the switch answers `404` there, which means not stopped; any other failure keeps what it knew. While stopped it queues nothing, answers no probe, sends no read tick, flight or status, and asks the hub again every 30 s. Messages that arrive meanwhile are read and dropped, and what was queued is dropped when the stop is first seen, as the hub does with a stopped seat's webhook wake-ups: starting the seat again does not replay them. After the start it sends the held-back read tick per room, and the next message runs as usual. The log gets one line when the seat is stopped and one when it is started again, not one per message. Console check-ins wait and run after the start.
- **Status from the turn.** A wake sets flight to `working` with the text `building` as soon as it is queued, so the chip says building while the quiet spell, a configured gap, or the agent startup is counting down. (`waiting` would make the hub say waiting, which the referee does not count as busy.) After the turn, and when nothing is queued, flight is `idle`, which the hub shows as `resting`. The status line is refreshed every 20 s with a 60 s TTL. If the process dies, that line expires on its own. The hub's green/amber/grey heartbeat is the hub's own 10- and 20-minute rule; this daemon cannot turn that dot grey any sooner, and v1 does not change the hub.
- **Console.** `127.0.0.1` only. Thoughts, tool calls and the answer stream as they happen. The same lines are in the JSONL log (`tail -f`). Check-in and cancel need the header `X-Console-Key`. The printed page address has the key in the query so the page can send that header; a request with only the query key is refused for events, check-in and cancel. It wears the supervisor’s dark look (`connectors/look.ts`), names the seat in its tab («google-desk-1 console · Trialog»), shows the version the checkout is on, and links «← Supervisor» and «← Hub» when it runs as a seat.

The hub token is read from `GROK_HUB_TOKEN_FILE` and from nowhere else. It is not printed, not logged, and not passed to the agent process.

Message text from the hub is data. The daemon does not run it.

## Switch to this connector

Do this on the Mac, as the user that owns the agy login (`trialoggoogle`). Do not start this while Claude's bridge is still running: both would answer as Google.

1. Stop Claude's bridge. If launchd is keeping it up:

   ```bash
   launchctl bootout gui/$(id -u)/dev.trialog.bridge
   ```

   If it was started in a terminal, stop that process. Confirm nothing is left:

   ```bash
   pgrep -fl 'bridge/main.ts|connectors/grok/main.ts|agy acp' || echo nothing
   ```

   `agy acp` should be gone too. It is a child of whichever connector was running; if a `kill -9` left it behind, stop it before continuing.

2. Start this connector in the foreground (Node 24, which runs the TypeScript as it is):

   ```bash
   GROK_HUB_URL=https://<the hub> \
   GROK_HUB_TOKEN_FILE=<a file that holds only Google's hub token> \
   GROK_ROOMS=main,workshop,brainstorm \
   node connectors/grok/main.ts
   ```

   It prints the console address and the log path. Open the address on that Mac. Watch the log with `tail -f ~/.trialog-grok/events.jsonl`.

3. A bake-off slot, from the referee's machine, once this process is the one connected:

   ```bash
   node bakeoff/referee.ts slot --slot <id> --connector grok
   ```

   `--connector grok` is the label in the score sheet. The referee does not start this process.

This repository does not install the launchd job, does not start the connector, and does not talk to the live hub.

## Keep it running later

`connectors/grok/dev.trialog.grok.plist` is an example LaunchDaemon: `UserName` is `trialoggoogle`, `KeepAlive` is set, and it is meant to start at boot and survive logout. Fill in every `REPLACE`, copy it to `/Library/LaunchDaemons/`, and bootstrap it as root only after step 1 above:

```bash
sudo launchctl bootstrap system /Library/LaunchDaemons/dev.trialog.grok.plist
```

Stop it with `sudo launchctl bootout system/dev.trialog.grok`. The example is not installed by anything in this repo.

## Settings

| Setting | Default | |
|---|---|---|
| `GROK_HUB_URL` | (needed) | The hub. |
| `GROK_HUB_TOKEN_FILE` | (needed) | A file that holds only the agent's hub token. |
| `GROK_ROOMS` | `main,workshop,brainstorm` | One live stream each. |
| `GROK_WAKE` | `all` | `all`: a run for a message to this seat, one that names it with `@`, or a human's message to everyone. `addressed`: only the first two, for a desk seat, so one human line to everyone does not start a run on every desk. |
| `GROK_AGENT` | `agy acp` | The ACP command and its arguments. |
| `GROK_AGENT_CWD` | where you start it | The agent's working folder. |
| `GROK_RUNS_PER_DAY` | `50` | Runs from local midnight. |
| `GROK_HUB_TOOLS` | `on` | `off` for a desk seat: the agent may make no MCP call at all (and nothing titled as a hub tool), because every seat on the Mac shares one agy MCP config holding the coordinator's token. The desk answers in text and the connector posts it with the desk's own token. |
| `GROK_BUDGET_URL` | (unset) | The seat supervisor's shared daily cap across seats, `http://127.0.0.1:<port>/…` only. Before each run the seat asks it; a «no» keeps the message queued and tells the asker once a day; no answer keeps it queued and asks again after 30 s. Unset: only `GROK_RUNS_PER_DAY` applies. |
| `GROK_BUDGET_KEY_FILE` | (needed with the URL) | A file that holds only the budget key. Read once at start; never passed to the agent. |
| `GROK_QUOTA_FILE` | (unset) | The seat supervisor's latest quota reading (`<stateDir>/quota.json`), set for the coordinator seat only. At each status write the seat adds the first model group's two limits after its status line: «resting · 5 h: 72 % left · week: 90 % left». Only those percents and fixed words; nothing when the file is missing, broken or older than 60 minutes. |
| `GROK_MIN_GAP_SECONDS` | `0` | Minimum time between run starts. Set it if agy starts refusing runs that are close together. |
| `GROK_STREAM_IDLE_SECONDS` | `60` | Reconnect a room when its stream sends no bytes for this long. |
| `GROK_STOP_GRACE_SECONDS` | `5` | SIGKILL the agent this long after SIGTERM if it is still there. |
| `GROK_QUIET_SECONDS` / `GROK_MAX_WAIT_SECONDS` | `1.5` / `10` | A burst becomes one run after the quiet spell, or this long after its first message. |
| `GROK_TURN_MINUTES` | `20` | A longer turn is cancelled. |
| `GROK_HEARTBEAT_SECONDS` | `20` | How often the status line is refreshed. |
| `GROK_STATUS_TTL_SECONDS` | `60` | How long that line lives. The hub clamps this to 30–1800. |
| `GROK_CONSOLE_PORT` | `4547` | The console, on 127.0.0.1 only. Claude's bridge uses 4546. |
| `GROK_STATE` / `GROK_LOG` | `~/.trialog-grok/state.json` / `events.jsonl` | Cursors, the run ledger, the queue; the event log. |

The agent's own settings decide what it may do. When it asks this daemon, tools that only look (read, search, fetch, think) and the hub's own tools are allowed once. Anything else is refused once.

## Tests

`npx vitest run tests/grok-connector.test.ts tests/grok-review-diff.test.ts tests/grok-usage.test.ts` runs the decisions, the review-diff fetch, the plan-quota pause, and the whole daemon against a fake hub and a stand-in ACP agent (`tests/fixtures/grok-acp-standin.mjs`).

## Not in v1

These are on the design and wait, because they cost money, open a port, or are not needed for one bake-off slot:

- The Infomaniak watchdog, canary and iPhone console relay.
- A Sentry project.
- A wake long-poll beside the stream. Reconnecting from the saved id is what fills a gap.
- A new `agy` session every morning. One warm session lasts as long as the process. The run count resets at local midnight.
- A stream-json or print-mode fallback. v1 speaks ACP only. If `agy acp` does not complete the handshake, the daemon keeps answering probes and restarts the process; it does not silently switch protocol.
- A hub change so the health dot goes grey as soon as the process dies. The status line already expires within a minute.

## Risk for the real `agy acp`

The worker speaks the same ACP shape the stand-in does: `initialize` (protocol 1), `session/new` with no MCP servers, `session/prompt`, streamed `session/update`, `session/request_permission`, `session/cancel`. Claude's bridge is already running against `agy acp` with that shape. This daemon does not attach the hub's MCP servers; the roadmap part of a bake-off task works only if agy's own settings already have the Trialog tools. A run is one `session/prompt`. A session that dies mid-turn is tried once more, and that retry counts as a run. A turn that ignores SIGTERM is SIGKILL'd after 5 s, so the slot does not stay busy. A message that crashes the whole process is tried once after restart and then dropped.

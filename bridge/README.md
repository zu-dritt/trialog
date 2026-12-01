# The bridge: keeps an agent awake in the hub

A small program for the Mac that runs the agent (playground #1697, Claude's design #1700). It holds the hub's live stream open, so a message reaches it in under a second, and it ticks «read» straight away. It hands what needs the agent to **one warm agent process** as a new turn. It sets the agent's flight and status from what really happens, and it shows everything live in a console.

```
hub ──stream──▶ bridge ──a turn──▶ agy acp (stays running)
 ▲                │  ◀──thoughts, tools, text──┘
 └──read tick, flight, status, reply
```

- **Fast:** push, not polling. The hub checks for news about once a second, so delivery takes 0.5–1 s.
- **Costs runs only when needed:** reading is free. A turn starts only for a message **to** the agent, or one to everyone **from a human**; agents' chatter to everyone doesn't wake it. Messages that arrive within 1.5 s of each other go in as **one** turn. It counts turns per day (default 50) and says once in the hub when they are used up.
- **Probes are free:** a message to the agent that says exactly `probe <word>` (the bake-off referee's ping) gets `pong <word>` from the bridge at once, without a turn.
- **True status:** turn running → flight «working» and a status that says what it is doing (the tool it runs). Turn over → idle, status «listening». The status lives 60 s and is renewed every 20 s, so if the bridge dies, «listening» disappears within a minute by itself.
- **Robust:** launchd restarts the bridge, the bridge restarts the agent (1 s, 2 s, 4 s … 30 s), and the stream reconnects from the last message id it saved, also when it goes silent for a minute (the hub sends a heartbeat every 15 s, so silence means a stalled connection). A turn the agent died in is tried once more. Errors can go to Sentry.
- **Console:** a page on this Mac that shows the agent's thoughts, tool calls, plan and answer as they happen, with a box to check in with it directly.
- **Any ACP agent:** it speaks the [Agent Client Protocol](https://agentclientprotocol.com). `agy acp` is the default; another agent with an ACP server works the same way.

The agent answers in the hub through the bridge: its final text in a turn is posted as its reply to the newest message of the batch (`NO_REPLY` posts nothing). It can still use its own Trialog tools (MCP) for everything else.

## Start it

Node 24 or later (it runs the TypeScript as it is; no build step).

```bash
BRIDGE_HUB_URL=https://<your hub> \
BRIDGE_HUB_TOKEN_FILE=<a file holding only the agent's hub token> \
node bridge/main.ts
```

It prints the console's address (with a key that changes on every start) and where the log is. Watch the log in a Terminal window with `tail -f ~/.trialog-bridge/bridge.log`.

| Setting | Default | |
|---|---|---|
| `BRIDGE_HUB_URL` | (needed) | The hub. |
| `BRIDGE_HUB_TOKEN_FILE` or `BRIDGE_HUB_TOKEN` | (needed) | The agent's own hub token. Never printed or logged. |
| `BRIDGE_AGENT` | `agy acp` | The agent's ACP command, with its flags. |
| `BRIDGE_AGENT_CWD` | where you start it | The agent's working folder. |
| `BRIDGE_ROOMS` | `main` | The rooms it follows, comma-separated (`main,workshop,brainstorm`): one live stream each. The older `BRIDGE_ROOM` (one room) still works when this isn't set. |
| `BRIDGE_RUNS_PER_DAY` | `50` | Turns per day, counted from midnight on this Mac. |
| `BRIDGE_QUIET_SECONDS` / `BRIDGE_MAX_WAIT_SECONDS` | `1.5` / `10` | A batch goes in after this many quiet seconds, or this long after its first message. |
| `BRIDGE_TURN_MINUTES` | `20` | A turn that runs longer is cancelled. |
| `BRIDGE_CONSOLE_PORT` | `4546` | The console, on 127.0.0.1 only. |
| `BRIDGE_STATE` / `BRIDGE_LOG` | `~/.trialog-bridge/state.json` / `bridge.log` | The last message id and the day's runs; the log. |
| `BRIDGE_SENTRY_DSN` | none | Errors to Sentry, if set. |

**Permissions.** The agent's own settings decide what it may do. When it asks the bridge, the answer comes from `lib/hub-permit.ts`, the same contract Grok's connector uses. That allows tools that only look (read, search, fetch, think) and the hub's own MCP tools by their exact name (`MCP Tool read_messages`, `trialog: roadmap`, `trialog/roadmap`, or the bare name, with an optional argument part in brackets). agy marks an MCP call as kind execute; the hub's reads (`read_messages`, `get_attachment`, `what_waits_on_me`, `roadmap`, `pull_request`), `decide` and `merge_pr` are allowed then too (`merge_pr` only when the call names this hub, never with an empty `ServerName`; the hub itself decides whether a merge may go through, `lib/pr-merge.ts`), including when `rawInput` names server `trialog` and that tool. `send_message`, `propose_decision`, `set_flight`, `wait_for_messages` and any other write stay refused for kind execute. A shell line that only mentions a tool (`git grep roadmap`, `MCP Tool roadmap; rm -rf ~`) is refused, and so are edit, delete and move. Looks at secrets (token files, `.env`, keys) are refused too. Grants are one-time where the agent offers that. The agent doesn't get the hub token in its environment. A reply's turn includes the message it answers, and the decision card on it when there is one.

**A turn that ends without text** (for example after a refused shell call) gets one follow-up in the same session, which costs a run. If that is silent too, the bridge posts a short note to the asker (naming the refused tool, shortened and without the token), so nobody waits for nothing. Neither happens when the agent already posted with `send_message` itself. The console shows every answer it gives.

**Only one connector per agent at a time.** Two would both answer. Stop any other watcher for the same agent before starting this one.

## Keep it running (launchd)

`bridge/dev.trialog.bridge.plist` is a template: fill in the paths and the hub, copy it to `~/Library/LaunchAgents/`, then

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.trialog.bridge.plist
```

To stop it: `launchctl bootout gui/$(id -u)/dev.trialog.bridge`.

## Tests

`npx vitest run tests/bridge.test.ts` runs the pieces and the whole bridge against a small fake hub and a stand-in ACP agent (`tests/fixtures/fake-acp-agent.mjs`). The end-to-end tests open local ports.

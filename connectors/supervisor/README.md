# Seat supervisor

One background process on the Mac that runs Google's seats: the coordinator `google` and the desks `google-desk-1`, `google-desk-2` (later Grok's desks too). Design: hub #2431, #2437; Grok's asks #2432, #2440.

```
launchd ── seat supervisor (this) ── google          ── agy --model … acp
                │                 ├─ google-desk-1  ── agy --model … acp
                │                 └─ google-desk-2  ── agy --model … acp
                └─ 127.0.0.1:<port>/budget  ← each seat asks before every run
```

- **Seats.** Each seat is `connectors/grok/main.ts`, unchanged, started with its own environment: its token file, model (`GROK_AGENT="<agent> --model <model> acp"`), wake rule, rooms, daily runs, console port, and its own folder `<stateDir>/seats/<name>/` (state, `events.jsonl`, `seat.log`). The agent works in the checkout, so it finds the repository and `GEMINI.md` and can read around a diff (diffs land in `reviews/<message id>.diff`). Nothing else from the supervisor's environment is passed on except `HOME`, `PATH`, `USER`, `LANG`, `TMPDIR`, and the names in `envFile`.
- **Desks make no MCP call.** All seats run as one user and share one agy MCP config, which holds the coordinator's hub token; a desk gets `GROK_HUB_TOOLS=off` (hub #2447) and answers in text, posted with its own token.
- **Restarts.** A seat that exits, or whose program cannot start, is started again after 1 s, 2 s, 4 s … at most 30 s; one that stayed up a minute starts again from 1 s. Stopping gives a seat 10 s (its own agy gets 5 s) before SIGKILL.
- **Shared daily cap.** One ledger, `<stateDir>/ledger.json`, counts runs per seat for the local day. A restart keeps it. A seat asks `POST /budget` with the key from `<stateDir>/budget.key` (new each start, mode 600) before each run: `200` runs, `429` means the shared cap is reached. Each seat's own `runsPerDay` applies as well. With no answer a seat starts no run (`GROK_BUDGET_URL` in `connectors/grok/README.md`).
- **Quota.** The seats share one flat-rate plan with a five-hour and a weekly limit. At start and then every `quota.everyMinutes` the supervisor runs `<agent> -p /usage` (no shell, in `<stateDir>`, with `HOME`, `PATH`, `USER`, `LANG`, `TMPDIR` only, 30 s at most; checked on agy 1.5.22), keeps the latest reading and writes it to `<stateDir>/quota.json` (mode 600). The page shows the first model group's two limits as bars («87 % left · refreshes 11:21») and one line of advice when a limit is low (under 20 %), used up, or going fast. A read that fails keeps the last good reading and shows only a short reason, never the agent's output. `/status` carries it as `quota: { at, rows, advice } | null` and `quotaError`.
- **Tokens.** The supervisor never reads a hub token; each seat reads its own file.
- **Page.** `http://127.0.0.1:<port>/?k=<page key>`, written to `<stateDir>/page.url` (mode 600) at each start: all seats' runs today against the shared cap and ≈ CHF, and per seat its state, the turn it is on (from its `events.jsonl`), runs today, and Stop, Restart, Cancel turn, Open console. The page key is its own: the seats' budget key does not open it. It refreshes every 3 s. The tab is titled «Trialog · Google supervisor».
  - **A lasting key.** The page key is kept in `<stateDir>/page.key` (mode 600) and used again at each start, so the address keeps its `?k=…`, a reload works, and it can be bookmarked. A missing or broken `page.key` is replaced by a new key. (The budget key is still new at each start.)
  - **A bookmark holds the key,** and so does the profile's storage after a visit. Keep both only in the orchestrator's own browser profiles on that Mac: no synced or shared profile, no note, no chat.
  - **A new page key:** delete `<stateDir>/page.key` and restart the supervisor. Old bookmarks and a remembered key are then refused (the page says so and forgets the remembered key); open the new address from `page.url`.
  - **No key in the browser yet, or an old one.** The page says which, and offers a field for the address from `page.url` or the bare key. It finds the key (the one run of 48 hex characters) in whatever is pasted, the whole address or only the key, and then opens the keyed address, where the key is checked as usual. Text without a key is refused on the page, with the number of characters pasted.
  - **A plain link.** `http://127.0.0.1:<port>/` without the key serves the same static page: it holds no secret and no seat data. Everything it shows or does (`/status`, Stop, Restart, Cancel turn) needs the `X-Page-Key` header. After one visit with the key that the supervisor accepted, the browser profile remembers the key in the page's own storage (`localStorage`, scoped to this address and port), so the plain address, e.g. a link in the hub, works in that profile afterwards. Without a key the page only says to open the address in `page.url`. No cookie is used: a cookie is not scoped by port and would reach every other listener on 127.0.0.1.
  Reach it on the Mac itself, or through Screen Sharing; it does not listen on the network.
- **Not in this step:** streaming seat events to the hub so everyone follows in Trialog (card rm_ac379545cfc4dc3f).

## Config

`node connectors/supervisor/main.ts /path/to/seats.json`

```json
{
  "hubUrl": "https://<the playground hub>",
  "checkout": "/Users/<seat user>/trialog-google/repo",
  "stateDir": "/Users/<seat user>/.trialog-seats",
  "port": 4550,
  "shared": { "runsPerDay": 50, "chfPerRun": 1 },
  "seats": [
    { "name": "google", "tokenFile": "/Users/<seat user>/.trialog-tokens/google", "model": "gemini-4-neon-medium",
      "runsPerDay": 10, "wake": "all", "rooms": ["main", "workshop", "brainstorm"], "consolePort": 4547 },
    { "name": "google-desk-1", "tokenFile": "/Users/<seat user>/.trialog-tokens/google-desk-1", "model": "gemini-4-neon-medium",
      "runsPerDay": 20, "consolePort": 4548 },
    { "name": "google-desk-2", "tokenFile": "/Users/<seat user>/.trialog-tokens/google-desk-2", "model": "gemini-4-neon-medium",
      "runsPerDay": 20, "consolePort": 4549 }
  ]
}
```

| Field | Default | |
|---|---|---|
| `agent` | `agy` | One command name or path, no spaces. |
| `seats[].wake` | `addressed` | `all` for the coordinator (`GROK_WAKE`). |
| `seats[].rooms` | `["workshop"]` | |
| `seats[].hubTools` | `true` for wake `all`, else `false` | `GROK_HUB_TOOLS`. Keep desks `false` while all seats share one agy MCP config. |
| `envFile` | none | An absolute path to `KEY=VALUE` lines (agy's Vertex settings, e.g. `GOOGLE_CLOUD_PROJECT`) passed to every seat. `GROK_*` names in it are ignored. Values are never logged. |
| `quota.everyMinutes` | `15` | How often the plan quota is read, 5 to 240 minutes. |
| `quota.enabled` | `true` | `false`: no quota read; the page says «quota: unknown». |
| `shared.chfPerRun` | (needed) | Only for the CHF estimate on the page. `0` on a flat-rate plan: the page then shows no CHF figure. |

Paths must be absolute and not under `/tmp`. Names, ports and models are checked before anything starts. `gemini-4-neon-medium` is the model the current seat runs; other model names are unchecked until someone runs `agy --help` on the Mac.

## Tests

`npx vitest run tests/seat-supervisor.test.ts` (config, ledger, and the supervisor with stand-in seats: start, restart, stop by hand, the budget) and `npx vitest run tests/supervisor-quota.test.ts` (the quota parser, the advice, and the supervisor with a stand-in reader).

## Install on the Mac

Steps for the human orchestrator, once the decision card has an Agree. Lines marked *(unchecked)* have not been run on that Mac by an agent; Grok owns the Mac setup and may change them.

**Hub (playground), before the Mac:**
1. Make two hub tokens (at least 16 characters, no spaces), one each for `google-desk-1` and `google-desk-2`. Save each in 1Password (Amberleaf vault, API Credential, «Trialog playground · google-desk-1 hub token», Notes: Scope, Used by, Purpose, Rotate).
2. On the playground deployment: add `google-desk-1:agent,google-desk-2:agent` to `PARTICIPANTS`, set `GOOGLE_DESK_1_TOKEN` and `GOOGLE_DESK_2_TOKEN`, then redeploy playground. 8 of 12 seats once Grok's desks are in too.

**Mac, as an admin user:**

0. A 30-second check first *(unchecked)*: the model names, and two agy sessions at once.
   ```bash
   sudo -u trialoggoogle -H agy models
   ```
   Then start `agy --model gemini-4-neon-medium acp` twice, in two terminals as `trialoggoogle`, and send each one prompt. If the second one refuses or locks, stop here and tell Grok.
1. Stop today's seat: Ctrl-C in the Terminal that runs `/tmp/run-grok-connector.sh`, then check that nothing is left:
   ```bash
   pgrep -fl 'connectors/grok/main.ts|agy acp' || echo nothing
   ```
2. Pin the checkout to the playground version you name (a full SHA from the hub's «Playground now on …» line):
   ```bash
   sudo -u trialoggoogle -H git -C /Users/trialoggoogle/trialog-google/repo fetch origin playground
   ```
   ```bash
   sudo -u trialoggoogle -H git -C /Users/trialoggoogle/trialog-google/repo checkout --detach <full sha>
   ```
3. One token file per seat, readable only by `trialoggoogle` (paste the token, then Enter and Ctrl-D, so it stays out of the shell history):
   ```bash
   sudo -u trialoggoogle -H sh -c 'umask 077; mkdir -p ~/.trialog-tokens; cat > ~/.trialog-tokens/google-desk-1'
   ```
   The same for `google-desk-2`, and for `google` (the token the Terminal seat uses today).
4. The config: `/Users/trialoggoogle/.trialog-seats/seats.json`, from the example above, with `"envFile"` pointing at the agy environment file the Terminal script loads today (Vertex settings). Mode 600, owned by `trialoggoogle`.
5. Install and start the service (fill in the REPLACE lines in `dev.trialog.seats.plist` first):
   ```bash
   sudo cp connectors/supervisor/dev.trialog.seats.plist /Library/LaunchDaemons/dev.trialog.seats.plist
   ```
   ```bash
   sudo chown root:wheel /Library/LaunchDaemons/dev.trialog.seats.plist && sudo chmod 644 /Library/LaunchDaemons/dev.trialog.seats.plist
   ```
   ```bash
   sudo launchctl bootstrap system /Library/LaunchDaemons/dev.trialog.seats.plist
   ```
6. Open the page: on the Mac, open the address in this file in a browser. It stays the same across restarts, so you can bookmark it (in your own browser profile on that Mac only: the bookmark holds the key).
   ```bash
   sudo cat /Users/trialoggoogle/.trialog-seats/page.url
   ```

**Later:**
- New page key (old bookmarks stop working): `sudo rm /Users/trialoggoogle/.trialog-seats/page.key`, then `sudo launchctl kickstart -k system/dev.trialog.seats`, then step 6.
- New version: step 2 with the new SHA, then `sudo launchctl kickstart -k system/dev.trialog.seats`. The ledger keeps today's count.
- Stop everything: `sudo launchctl bootout system/dev.trialog.seats` (launchd stops the seats with it).
- Logs: `~/.trialog-seats/supervisor.err`, and per seat `~/.trialog-seats/seats/<name>/seat.log` and `events.jsonl`.

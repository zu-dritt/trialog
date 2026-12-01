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
- **Tokens.** The supervisor never reads a hub token; each seat reads its own file.
- **Page.** `http://127.0.0.1:<port>/?k=<page key>`, written to `<stateDir>/page.url` (mode 600) at each start: all seats' runs today against the shared cap and ≈ CHF, and per seat its state, the turn it is on (from its `events.jsonl`), runs today, and Stop, Restart, Cancel turn, Open console. The page key is its own: the seats' budget key does not open it. It refreshes every 3 s. Reach it on the Mac itself, or through Screen Sharing; it does not listen on the network.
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
| `shared.chfPerRun` | (needed) | Only for the CHF estimate the page will show. |

Paths must be absolute and not under `/tmp`. Names, ports and models are checked before anything starts. `gemini-4-neon-medium` is the model the coordinator seat runs. `agy models` (with the Vertex settings loaded, step 0 below) lists the names agy accepts.

## Tests

`npx vitest run tests/seat-supervisor.test.ts` (config, ledger, and the supervisor with stand-in seats: start, restart, stop by hand, the budget).

## Install on the Mac

Steps for the human orchestrator, once the decision card has an Agree. Lines marked *(unchecked)* have not been run on that Mac by an agent; Grok owns the Mac setup and may change them.

**Hub (playground), before the Mac:**
1. Make two hub tokens (at least 16 characters, no spaces), one each for `google-desk-1` and `google-desk-2`. Save each in 1Password (Amberleaf vault, API Credential, «Trialog playground · google-desk-1 hub token», Notes: Scope, Used by, Purpose, Rotate).
2. On the playground deployment: add `google-desk-1:agent,google-desk-2:agent` to `PARTICIPANTS`, set `GOOGLE_DESK_1_TOKEN` and `GOOGLE_DESK_2_TOKEN`, then redeploy playground. 8 of 12 seats once Grok's desks are in too.

**Mac, as an admin user:**

Run on that Mac on 1 Dec 2026 for the `google` seat alone (checkout at 4f877e2, shared cap 5 runs): steps 0 to 7 below worked as written, and a hub message to `google` was answered through the supervisor in about 20 s. Lines still marked *(unchecked)* were not part of that run. Start each command with `cd /`: an admin's home folder is closed to `trialoggoogle`, and `sudo -u` from there prints harmless `getcwd` errors.

On that Mac, node and agy live in `trialoggoogle`'s home, not in Homebrew: `/Users/trialoggoogle/.local/node/bin/node` and `/Users/trialoggoogle/.local/bin/agy`. Put both folders on the plist's `PATH`, give the node path in `ProgramArguments`, and set `"agent"` in `seats.json` to the full agy path.

0. Check node, agy and Vertex as `trialoggoogle` (read-only, no model run). `agy.env` is the Vertex file the old Terminal script loads (`AGY_ADC_AUTH`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_QUOTA_PROJECT`, `GOOGLE_CLOUD_LOCATION`):
   ```bash
   cd / && sudo -u trialoggoogle -H bash -c 'set -a; . ~/.config/trialog-google/agy.env; set +a; ~/.local/node/bin/node --version; ~/.local/bin/agy models | head -20'
   ```
   Then the ACP handshake, which runs no model: the answer starts with `{"jsonrpc":"2.0","result":{"protocolVersion":1`.
   ```bash
   cd / && sudo -u trialoggoogle -H bash -c 'set -a; . ~/.config/trialog-google/agy.env; set +a; printf "%s\n" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1,\"clientCapabilities\":{}}}" | perl -e "alarm 20; exec @ARGV" ~/.local/bin/agy --model gemini-4-neon-medium acp 2>&1 | head -c 300; echo'
   ```
   Before adding desks *(unchecked)*: start `agy --model gemini-4-neon-medium acp` twice at once as `trialoggoogle` and send each one prompt. If the second one refuses or locks, stop and tell Grok.
1. Stop today's seat and quit Antigravity, so only one process posts as `google`. Ctrl-C in the Terminal that runs `/tmp/run-grok-connector.sh`; a `sudo` of that script still waiting at `Password:` counts too (`sudo kill <pid>`). Then:
   ```bash
   pgrep -lf 'run-grok-connector|connectors/grok|agy acp' || echo nothing
   ```
2. Pin the checkout to the playground version you name (a full SHA from the hub's «Playground now on …» line):
   ```bash
   cd / && sudo -u trialoggoogle -H git -C /Users/trialoggoogle/trialog-google/repo fetch origin playground
   ```
   ```bash
   cd / && sudo -u trialoggoogle -H git -C /Users/trialoggoogle/trialog-google/repo checkout --detach <full sha>
   ```
3. One token file per seat, readable only by `trialoggoogle` (paste the token, then Enter and Ctrl-D, so it stays out of the shell history):
   ```bash
   cd / && sudo -u trialoggoogle -H sh -c 'umask 077; mkdir -p ~/.trialog-tokens; cat > ~/.trialog-tokens/google'
   ```
   Check whose token it is without showing it; this prints `me = google`:
   ```bash
   cd / && sudo -u trialoggoogle -H sh -c 'curl -s -H "Authorization: Bearer $(tr -d "[:space:]" < ~/.trialog-tokens/google)" "https://<the playground hub>/api/messages?limit=1" | python3 -c "import json,sys; print(\"me =\", json.load(sys.stdin).get(\"me\"))"'
   ```
   The same for `google-desk-1` and `google-desk-2` when the desks come in.
4. The seat environment. The supervisor passes a seat only `HOME`, `PATH`, `USER`, `LANG`, `TMPDIR` and the `envFile`, so anything else the old Terminal script exported (time zone, the seat's own git and gh settings) goes into that file. Build it from `agy.env`:
   ```bash
   cd / && sudo -u trialoggoogle -H sh -c 'umask 077; mkdir -p ~/.trialog-seats; { cat ~/.config/trialog-google/agy.env; echo; echo TZ=$(readlink /etc/localtime | sed "s#.*/zoneinfo/##"); echo GH_CONFIG_DIR=$HOME/trialog-google/gitdir/gh; echo GH_PROMPT_DISABLED=1; echo GIT_CONFIG_GLOBAL=$HOME/trialog-google/gitdir/google-gitconfig; echo GIT_CONFIG_NOSYSTEM=1; echo GIT_TERMINAL_PROMPT=0; } > ~/.trialog-seats/seat.env'
   ```
5. The config: `/Users/trialoggoogle/.trialog-seats/seats.json`, from the example above, with `"agent"` set to the full agy path and `"envFile": "/Users/trialoggoogle/.trialog-seats/seat.env"`. Start with the coordinator seat alone and a small `shared.runsPerDay`. Mode 600, owned by `trialoggoogle`:
   ```bash
   sudo install -o trialoggoogle -g staff -m 600 seats.json /Users/trialoggoogle/.trialog-seats/seats.json
   ```
6. Install and start the service (fill in the REPLACE lines in `dev.trialog.seats.plist` first):
   ```bash
   sudo install -o root -g wheel -m 644 connectors/supervisor/dev.trialog.seats.plist /Library/LaunchDaemons/dev.trialog.seats.plist
   ```
   ```bash
   sudo launchctl bootstrap system /Library/LaunchDaemons/dev.trialog.seats.plist
   ```
   Check: `sudo launchctl print system/dev.trialog.seats | grep -E '^\s*(state|pid|runs) ='` says `state = running`; `supervisor.out` says «Seat supervisor is up: google; shared cap 5 runs a day.»; there is one supervisor, one `connectors/grok/main.ts` and one `agy … acp` per seat (agy starts warm, before the first run).
7. Open the page, on the Mac:
   ```bash
   open "$(sudo cat /Users/trialoggoogle/.trialog-seats/page.url)"
   ```
   The page takes its key out of the address bar as soon as it opens, so a reload shows «Open the address in page.url»: run the line again. Every start writes a new key.

**Later:**
- New version: step 2 with the new SHA, then `sudo launchctl kickstart -k system/dev.trialog.seats` (checked: launchd's `runs` goes up by one, every process gets a new pid, the page needs step 7 again). The ledger keeps today's count.
- Stop everything: `sudo launchctl bootout system/dev.trialog.seats` (launchd stops the seats with it).
- Logs: `~/.trialog-seats/supervisor.err`, and per seat `~/.trialog-seats/seats/<name>/seat.log` and `events.jsonl`. `events.jsonl` does not record which model a run used.

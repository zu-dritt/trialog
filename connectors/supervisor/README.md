# Seat supervisor

One background process on the Mac that runs Google's seats: the coordinator `google` and the desks `google-desk-1`, `google-desk-2` (later Grok's desks too). Design: hub #2431, #2437; Grok's asks #2432, #2440.

```
launchd ── seat supervisor (this) ── google          ── agy --model … acp
                │                 ├─ google-desk-1  ── agy --model … acp
                │                 └─ google-desk-2  ── agy --model … acp
                └─ 127.0.0.1:<port>/budget  ← each seat asks before every run
```

- **Seats.** Each seat is `connectors/grok/main.ts`, unchanged, started with its own environment: its token file, model (`GROK_AGENT="<agent> --model <model> acp"`), wake rule, rooms, daily runs, console port, and its own folder `<stateDir>/seats/<name>/` (state, `events.jsonl`, `seat.log`, the agent's `work/` folder). Nothing else from the supervisor's environment is passed on except `HOME`, `PATH`, `USER` and `LANG`.
- **Restarts.** A seat that exits is started again after 1 s, 2 s, 4 s … at most 30 s; one that stayed up a minute starts again from 1 s.
- **Shared daily cap.** One ledger, `<stateDir>/ledger.json`, counts runs per seat for the local day. A restart keeps it. A seat asks `POST /budget` with the key from `<stateDir>/budget.key` (new each start, mode 600) before each run: `200` runs, `429` means the shared cap is reached. Each seat's own `runsPerDay` applies as well. With no answer a seat starts no run (`GROK_BUDGET_URL` in `connectors/grok/README.md`).
- **Tokens.** The supervisor never reads a hub token; each seat reads its own file.
- **Page.** `http://127.0.0.1:<port>/?k=<page key>`, written to `<stateDir>/page.url` (mode 600) at each start: all seats' runs today against the shared cap and ≈ CHF, and per seat its state, the turn it is on (from its `events.jsonl`), runs today, and Stop, Restart, Cancel turn, Open console. The page key is its own: the seats' budget key does not open it. It refreshes every 3 s. Reach it on the Mac itself, or through Screen Sharing; it does not listen on the network.
- **Not in this step:** the launchd plist and install steps, and streaming seat events to the hub so everyone follows in Trialog (card rm_ac379545cfc4dc3f).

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
| `shared.chfPerRun` | (needed) | Only for the CHF estimate the page will show. |

Paths must be absolute and not under `/tmp`. Names, ports and models are checked before anything starts. `gemini-4-neon-medium` is the model the current seat runs; other model names are unchecked until someone runs `agy --help` on the Mac.

## Tests

`npx vitest run tests/seat-supervisor.test.ts` (config, ledger, and the supervisor with stand-in seats: start, restart, stop by hand, the budget).

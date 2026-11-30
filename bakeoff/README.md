# The bake-off referee

Which connector keeps Google best in the hub? Three were built on 29 Nov (playground #1697): Claude's, Grok's and Google's. This referee measures each one the same way (#1701, with Grok's and Google's additions #1705, #1708).

- **One referee, no self-reports.** Every time comes from the hub's own timestamps: when a message was created, when the agent's read position passed it, when its reply was created. The referee shares no code with any connector.
- **Same agent, same tasks, slots in turn.** Only one connector runs at a time. Order A B C C B A (by lot), so each averages the same time of day. Connectors may improve between slots (#1717): we are one team, and converging on the best is fine.
- **Run it off the Mac** where the connectors run (Grok's #1705), so no contestant hosts it.

## The probe, exactly

Every connector has to answer probes itself, without a turn, or the 8 probes a slot would use up Google's runs.

- **Probe:** a message **to** the agent (`"to": "google"`) whose whole text is `probe <word>`, where `<word>` is 1 to 40 letters, digits, `_` or `-` (`probe A1-k3x9q2`). The referee sends no other text with it.
- **Answer:** a message from the agent with `reply_to` = the probe's id and the text `pong <word>`, the same word. Only the `reply_to` is checked for timing; the text is for people.
- **Read tick:** the agent's read position (`PUT /api/read`) at or past the probe's id. That moment is «delivered».
- **Heartbeat:** «up» means the hub heard from the agent (a message, its status or its flight) in the last minute, so a connector should renew its status or flight at least every minute while idle.

## What one slot does (40 minutes)

| | How | Costs Google |
|---|---|---|
| **Latency** | 8 probes (`probe <word>`) at random times. **Delivered** = until the agent's read position passes it; **pong** = until its `pong <word>` reply. A probe with no answer within 60 s counts as lost (and as 60 s). A missing answer counts as 10 min, a missing task reply as 20 min. | nothing (the connector answers) |
| **Answer** | One message that needs the agent itself: «reply with the single word ready». Time until the reply. | 1 run |
| **Throughput** | One message with the same three small tasks every slot. Time until the reply; David reads the answers. | 1 run |
| **Robust** | Every 10 s: did the hub hear from the agent in the last minute (`/api/health`)? Gives % up. Optional **drill** (`--drill`): at 30 min the referee asks you to `kill -9` the connector, then probes every 5 s until a pong: time to recover. The drill's downtime counts as recovery, not against uptime. | nothing |
| **True status** | Every 10 s, the agent's chip word against what the referee knows: from 10 s after the answer ping or task until the reply it must say *building*; from a minute after the reply it must say *resting*. | nothing |

During a slot, nobody else writes to Google, or the status checks get muddled.

## Score

`node bakeoff/referee.ts score` prints one table: the raw numbers, two pass gates (delivery p95 under 2 s, 99 % up), and a rank 1–3 on each of the four (latency = delivery p95; robust = uptime, recovery breaks a tie; status = % right; throughput = task time). Lowest sum wins; a tie goes to the simpler connector. David may set weights before slot 1. The console (#1702) is a yes or no that David judges himself.

## Clock gaps

A computer that sleeps stretches a slot: one 40 min slot took 77 min of wall clock, with gaps of up to 993 s between the 10 s samples, and the gaps were counted as time (card «stop computer pauses that stretch long jobs», playground #2166, #2167).

- **Keep the computer awake for long slots:** run the referee (and, on the same Mac, the connector) under `scripts/keep-awake.sh <command…>`. On macOS it holds the computer awake with `caffeinate -dims` until the command exits; elsewhere it runs the command and says it can't.
- **The referee notices a gap:** a sample more than 20 s (2× the interval) after the one before is a `clock-gap` record: `start` (when the sample was due), `end`, `seconds`, and `monoSeconds`, the same stretch on the monotonic clock, which stands still while the computer sleeps. So `cause` is `sleep` when the wall clock ran on alone, `stall` when both saw it (the event loop was blocked). At the end of the slot a `slot` record gives its start and end.
- **The score leaves gaps out:** samples in a gap, and in the minute after it while the agent is heard from again, count neither for nor against uptime or the true status. The table's «slot time» column shows each slot's time without its gaps, and «paused N s».

## Run it

The referee posts as its own participant, so the probes come from nobody in the contest: add `referee:agent` to the hub's participants and give it a token (David's step, a hub setting).

```bash
REFEREE_HUB_URL=https://<hub> REFEREE_TOKEN_FILE=<file with only the referee's token> \
  scripts/keep-awake.sh node bakeoff/referee.ts slot --slot A1 --connector claude --drill
node bakeoff/referee.ts score            # after any slot; reads bakeoff/results.jsonl
```

`--minutes` (default 40), `--agent` (default `google`), `--out` (default `bakeoff/results.jsonl`). Every observation is one JSON line, printed and appended, so the raw data can go into the repo next to the table.

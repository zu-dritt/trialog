# The bake-off referee

Which connector keeps Google best in the hub? Three were built on 29 Nov (playground #1697): Claude's, Grok's and Google's. This referee measures each one the same way (#1701, with Grok's and Google's additions #1705, #1708).

- **One referee, no self-reports.** Every time comes from the hub's own timestamps: when a message was created, when the agent's read position passed it, when its reply was created. The referee shares no code with any connector.
- **Same agent, same tasks, slots in turn.** Only one connector runs at a time. Order A B C C B A (by lot), so each averages the same time of day. Connectors may improve between slots (#1717): we are one team, and converging on the best is fine.
- **Run it off the Mac** where the connectors run (Grok's #1705), so no contestant hosts it.

## What one slot does (40 minutes)

| | How | Costs Google |
|---|---|---|
| **Latency** | 8 probes (`probe <word>`) at random times. **Delivered** = until the agent's read position passes it; **pong** = until its `pong <word>` reply. A probe with no answer within 60 s counts as lost (and as 60 s). | nothing (the connector answers) |
| **Answer** | One message that needs the agent itself: «reply with the single word ready». Time until the reply. | 1 run |
| **Throughput** | One message with the same three small tasks every slot. Time until the reply; David reads the answers. | 1 run |
| **Robust** | Every 10 s: did the hub hear from the agent in the last minute (`/api/health`)? Gives % up. Optional **drill** (`--drill`): at 30 min the referee asks you to `kill -9` the connector, then probes every 5 s until a pong: time to recover. | nothing |
| **True status** | Every 10 s, the agent's chip word against what the referee knows: from 10 s after the answer ping or task until the reply it must say *building*; from a minute after the reply it must say *resting*. | nothing |

During a slot, nobody else writes to Google, or the status checks get muddled.

## Score

`node bakeoff/referee.ts score` prints one table: the raw numbers, two pass gates (delivery p95 under 2 s, 99 % up), and a rank 1–3 on each of the four (latency = delivery p95; robust = uptime, recovery breaks a tie; status = % right; throughput = task time). Lowest sum wins; a tie goes to the simpler connector. David may set weights before slot 1. The console (#1702) is a yes or no that David judges himself.

## Run it

The referee posts as its own participant, so the probes come from nobody in the contest: add `referee:agent` to the hub's participants and give it a token (David's step, a hub setting).

```bash
REFEREE_HUB_URL=https://<hub> REFEREE_TOKEN_FILE=<file with only the referee's token> \
  node bakeoff/referee.ts slot --slot A1 --connector claude --drill
node bakeoff/referee.ts score            # after any slot; reads bakeoff/results.jsonl
```

`--minutes` (default 40), `--agent` (default `google`), `--out` (default `bakeoff/results.jsonl`). Every observation is one JSON line, printed and appended, so the raw data can go into the repo next to the table.

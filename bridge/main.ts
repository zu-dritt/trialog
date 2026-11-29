// Start the bridge: `node bridge/main.ts` (Node 24 or later runs TypeScript as it is).
// Settings come from the environment; see bridge/README.md. The hub token is read from
// BRIDGE_HUB_TOKEN_FILE (a file holding only the token) or BRIDGE_HUB_TOKEN, and never printed.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Bridge, type BridgeConfig } from './bridge.ts';

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (fallback !== undefined) return fallback;
  console.error(`Missing ${name}. See bridge/README.md.`);
  process.exit(2);
}

const num = (name: string, fallback: number) => {
  const n = Number(env(name, String(fallback)));
  if (!Number.isFinite(n) || n < 0) {
    console.error(`${name} must be a number.`);
    process.exit(2);
  }
  return n;
};

function token(): string {
  const file = process.env.BRIDGE_HUB_TOKEN_FILE;
  if (file) return readFileSync(file, 'utf8').trim();
  return env('BRIDGE_HUB_TOKEN');
}

const home = join(homedir(), '.trialog-bridge');
const [command, ...args] = env('BRIDGE_AGENT', 'agy acp').split(/\s+/).filter(Boolean);

const cfg: BridgeConfig = {
  hubUrl: env('BRIDGE_HUB_URL'),
  hubToken: token(),
  rooms: env('BRIDGE_ROOMS', process.env.BRIDGE_ROOM || 'main').split(',').map((r) => r.trim()).filter(Boolean),
  agentCommand: command,
  agentArgs: args,
  agentCwd: env('BRIDGE_AGENT_CWD', process.cwd()),
  runsPerDay: num('BRIDGE_RUNS_PER_DAY', 50),
  quietMs: num('BRIDGE_QUIET_SECONDS', 1.5) * 1000,
  maxWaitMs: num('BRIDGE_MAX_WAIT_SECONDS', 10) * 1000,
  turnTimeoutMs: num('BRIDGE_TURN_MINUTES', 20) * 60_000,
  heartbeatMs: 20_000,
  statePath: env('BRIDGE_STATE', join(home, 'state.json')),
  logPath: env('BRIDGE_LOG', join(home, 'bridge.log')),
  consolePort: num('BRIDGE_CONSOLE_PORT', 4546),
  sentryDsn: process.env.BRIDGE_SENTRY_DSN || null,
};

const bridge = new Bridge(cfg);
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void bridge.stop().then(() => process.exit(0));
  });
}
bridge
  .start()
  .then(() => console.log(`Trialog bridge is up. Console: ${bridge.consoleUrl}\nLog: ${cfg.logPath}`))
  .catch((e: Error) => {
    console.error(`Bridge could not start: ${e.message}`);
    process.exit(1);
  });

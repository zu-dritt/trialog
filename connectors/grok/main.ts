// Start the connector: `node connectors/grok/main.ts` (Node 24 runs TypeScript as it is).
// The hub token is read from GROK_HUB_TOKEN_FILE and from nowhere else. It is never printed.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { quotaStatusText } from '../supervisor/quota.ts';
import { buildName, currentVersion } from '../supervisor/update.ts';
import { budgetUrlAllowed } from './budget.ts';
import type { ConsoleVersion } from './console.ts';
import { GrokConnector, type GrokConfig } from './daemon.ts';
import { isAgyCommand, spawnUsage } from './usage.ts';
import {
  agentEnvironment,
  DEFAULT_CONSOLE_PORT,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_MIN_GAP_MS,
  DEFAULT_QUIET_MS,
  DEFAULT_ROOMS,
  DEFAULT_RUNS_PER_DAY,
  DEFAULT_STATUS_TTL_S,
  DEFAULT_STOP_GRACE_MS,
  DEFAULT_STREAM_IDLE_MS,
  WAKE_MODES,
  type WakeMode,
} from './decide.ts';

function env(name: string, fallback: string | undefined, source: Readonly<Record<string, string | undefined>>): string {
  const value = source[name];
  if (value !== undefined && value !== '') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing ${name}. See connectors/grok/README.md.`);
}

function num(name: string, fallback: number, source: Readonly<Record<string, string | undefined>>): number {
  const n = Number(env(name, String(fallback), source));
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number.`);
  return n;
}

/** The token file holds only the token. The error never includes the file's contents. */
export function readHubToken(file: string | undefined, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): string {
  if (!file) throw new Error('Set GROK_HUB_TOKEN_FILE to a file that holds only the hub token.');
  let raw: string;
  try {
    raw = read(file);
  } catch {
    throw new Error('Could not read GROK_HUB_TOKEN_FILE.');
  }
  const token = raw.replace(/^\uFEFF/, '').trim();
  if (token.length < 16 || /\s/.test(token)) throw new Error('GROK_HUB_TOKEN_FILE must hold one token of at least 16 characters.');
  return token;
}

/** GROK_HUB_TOOLS: on (default) or off. */
export function onOff(name: string, source: Readonly<Record<string, string | undefined>>): boolean {
  const value = (source[name] ?? 'on').trim().toLowerCase();
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw new Error(`${name} must be on or off.`);
}

/** The shared cap is used only when GROK_BUDGET_URL is set; then its key file is needed too. */
export function readBudget(
  source: Readonly<Record<string, string | undefined>>,
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { url: string; key: string } | undefined {
  const url = source.GROK_BUDGET_URL?.trim();
  if (!url) return undefined;
  if (!budgetUrlAllowed(url)) throw new Error('GROK_BUDGET_URL must be http://127.0.0.1:<port>/… (the seat supervisor on this Mac).');
  const file = source.GROK_BUDGET_KEY_FILE;
  if (!file) throw new Error('GROK_BUDGET_URL needs GROK_BUDGET_KEY_FILE, a file that holds only the budget key.');
  let raw: string;
  try {
    raw = read(file);
  } catch {
    throw new Error('Could not read GROK_BUDGET_KEY_FILE.');
  }
  const key = raw.replace(/^\uFEFF/, '').trim();
  if (key.length < 16 || /\s/.test(key)) throw new Error('GROK_BUDGET_KEY_FILE must hold one key of at least 16 characters.');
  return { url, key };
}

/**
 * The status line's quota from the supervisor's reading (GROK_QUOTA_FILE, its <stateDir>/quota.json):
 * «5 h: 72 % left · week: 90 % left». Null when there is no file, it can't be read, or the reading is stale.
 */
export function readQuotaFile(
  file: string,
  now: () => number = Date.now,
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): string | null {
  try {
    return quotaStatusText(JSON.parse(read(file)), now());
  } catch {
    return null;
  }
}

/** The checkout's commit and its name («Trialog v0.3 · build 302 · PR 300»). Null when git cannot say. Never rejects. */
export async function checkoutVersion(checkout: string): Promise<ConsoleVersion | null> {
  const result = await currentVersion(checkout);
  if (!result.ok) return null;
  return { ...result.current, name: (await buildName(checkout, result.current.sha)).slice(0, 80) };
}

export function loadConfig(source: Readonly<Record<string, string | undefined>>, paths: { cwd: string; home: string }): GrokConfig {
  const dir = join(paths.home, '.trialog-grok');
  const [command, ...args] = env('GROK_AGENT', 'agy acp', source).split(/\s+/).filter(Boolean);
  const rooms = env('GROK_ROOMS', DEFAULT_ROOMS.join(','), source).split(',').map((room) => room.trim()).filter(Boolean);
  if (!rooms.length) throw new Error('GROK_ROOMS is empty.');
  const ttl = num('GROK_STATUS_TTL_SECONDS', DEFAULT_STATUS_TTL_S, source);
  const wake = env('GROK_WAKE', 'all', source).trim() as WakeMode;
  if (!WAKE_MODES.includes(wake)) throw new Error(`GROK_WAKE must be one of: ${WAKE_MODES.join(', ')}.`);
  const hubToken = readHubToken(source.GROK_HUB_TOKEN_FILE);
  return {
    hubUrl: env('GROK_HUB_URL', undefined, source),
    hubToken,
    rooms,
    agentCommand: command,
    agentArgs: args,
    agentCwd: env('GROK_AGENT_CWD', paths.cwd, source),
    runsPerDay: num('GROK_RUNS_PER_DAY', DEFAULT_RUNS_PER_DAY, source),
    minGapMs: num('GROK_MIN_GAP_SECONDS', DEFAULT_MIN_GAP_MS / 1000, source) * 1000,
    quietMs: num('GROK_QUIET_SECONDS', DEFAULT_QUIET_MS / 1000, source) * 1000,
    maxWaitMs: num('GROK_MAX_WAIT_SECONDS', DEFAULT_MAX_WAIT_MS / 1000, source) * 1000,
    turnTimeoutMs: num('GROK_TURN_MINUTES', 20, source) * 60_000,
    stopGraceMs: num('GROK_STOP_GRACE_SECONDS', DEFAULT_STOP_GRACE_MS / 1000, source) * 1000,
    streamIdleMs: num('GROK_STREAM_IDLE_SECONDS', DEFAULT_STREAM_IDLE_MS / 1000, source) * 1000,
    heartbeatMs: num('GROK_HEARTBEAT_SECONDS', DEFAULT_HEARTBEAT_MS / 1000, source) * 1000,
    statusTtlSeconds: Math.min(1800, Math.max(30, Math.round(ttl))),
    statePath: env('GROK_STATE', join(dir, 'state.json'), source),
    logPath: env('GROK_LOG', join(dir, 'events.jsonl'), source),
    consolePort: num('GROK_CONSOLE_PORT', DEFAULT_CONSOLE_PORT, source),
    wake,
    budget: readBudget(source),
    hubTools: onOff('GROK_HUB_TOOLS', source),
    // Same binary as the turn, without the model arguments: `agy -p /usage`. Another command has no plan reading.
    readUsage: isAgyCommand(command) ? () => spawnUsage(command, agentEnvironment(source, hubToken)) : undefined,
    // The supervisor names the checkout it runs from; the console shows that commit as the supervisor's page does.
    readVersion: source.GROK_AGENT_CWD ? () => checkoutVersion(source.GROK_AGENT_CWD!) : undefined,
    // The supervisor names its quota reading for the coordinator seat only; the status line carries its numbers.
    readQuota: source.GROK_QUOTA_FILE?.trim() ? () => readQuotaFile(source.GROK_QUOTA_FILE!.trim()) : undefined,
  };
}

/** What the process prints on a successful start. The hub token is not part of it. */
export function startupLines(consoleUrl: string, logPath: string | null): string {
  return [
    'Grok connector is up.',
    `Console: ${consoleUrl}`,
    'The page address carries the key. Events, check-in and cancel then send it as the X-Console-Key header.',
    `Log: ${logPath ?? 'stdout'}`,
  ].join('\n');
}

const isMain = process.argv[1] && /(?:^|\/)main\.ts$/.test(process.argv[1]);

if (isMain) {
  let token = '';
  try {
    const cfg = loadConfig(process.env, { cwd: process.cwd(), home: homedir() });
    token = cfg.hubToken;
    const connector = new GrokConnector(cfg);
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      process.on(sig, () => {
        void connector.stop().then(() => process.exit(0));
      });
    }
    connector
      .start()
      .then(() => process.stdout.write(`${startupLines(connector.consoleUrl, cfg.logPath)}\n`))
      .catch((e: Error) => {
        process.stderr.write(`${e.message.split(token).join('[redacted]')}\n`);
        process.exit(1);
      });
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Could not start.';
    process.stderr.write(`${token ? message.split(token).join('[redacted]') : message}\n`);
    process.exit(2);
  }
}

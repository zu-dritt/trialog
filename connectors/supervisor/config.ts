// The seat supervisor's config: one JSON file that says which seats run on this Mac, with which
// model, wake rule, rooms and daily runs, and the cap all of them share (hub #2437). Parsing is
// pure, so a wrong file is refused with a message that names the field, before anything starts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAME_PATTERN } from '../../lib/shared.ts';

export interface SeatConfig {
  /** The hub participant this seat signs in as, e.g. google-desk-1. */
  name: string;
  /** A file that holds only this seat's hub token. */
  tokenFile: string;
  /** Passed to the agent as `--model <model>`. */
  model: string;
  runsPerDay: number;
  wake: 'all' | 'addressed';
  rooms: string[];
  consolePort: number;
  /** MCP tools for the agent (GROK_HUB_TOOLS). Default: on for wake «all» (the coordinator), off for a desk. */
  hubTools: boolean;
}

export interface SupervisorConfig {
  hubUrl: string;
  /** The repository checkout the seats run from (connectors/grok/main.ts). */
  checkout: string;
  /** Ledger, budget key, and one folder per seat (state, log, agent working folder). */
  stateDir: string;
  /** The supervisor's own port on 127.0.0.1: the budget and, later, the page. */
  port: number;
  /** The agent command; the seat's model goes in between: `<agent> --model <model> acp`. */
  agent: string;
  /** Optional KEY=VALUE file passed to every seat (agy's Vertex settings, e.g. GOOGLE_CLOUD_PROJECT). */
  envFile: string | null;
  shared: { runsPerDay: number; chfPerRun: number };
  /** The plan quota (`<agent> -p /usage`): read at start and then every `everyMinutes`, unless off. */
  quota: { everyMinutes: number; enabled: boolean };
  /** The «Update» button: which branch the checkout follows, and how often the supervisor looks for a newer commit. */
  update: { enabled: boolean; remote: string; branch: string; checkEveryMinutes: number };
  seats: SeatConfig[];
}

const MODEL = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const AGENT = /^[A-Za-z0-9_./-]+$/;
const ROOM = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A git remote name: it starts with a letter or digit, so it can never be read as an option. */
export const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
/** A git branch name: words of letters, digits, «_», «-» and single dots, joined by «/». No «..», no «@», no «:». */
export const BRANCH_NAME = /^(?=.{1,80}$)[A-Za-z0-9][A-Za-z0-9_-]*(?:[./][A-Za-z0-9_-]+)*$/;

export class SupervisorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupervisorConfigError';
  }
}

function fail(message: string): never {
  throw new SupervisorConfigError(message);
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(`${field} must be a non-empty text.`);
  return value.trim();
}

function count(value: unknown, field: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) fail(`${field} must be a whole number from 0 to ${max}.`);
  return value;
}

function port(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1024 || value > 65535) fail(`${field} must be a port from 1024 to 65535.`);
  return value;
}

function absolute(value: unknown, field: string): string {
  const path = text(value, field);
  if (!path.startsWith('/')) fail(`${field} must be an absolute path.`);
  if (path.startsWith('/tmp/') || path.startsWith('/private/tmp/')) fail(`${field} must not be under /tmp (card rm_1229c2b4fbb3aadc).`);
  return path;
}

/** Parses and checks the config. Throws SupervisorConfigError naming the first problem. */
export function parseConfig(raw: unknown): SupervisorConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('The config must be a JSON object.');
  const c = raw as Record<string, unknown>;
  const hubUrl = text(c.hubUrl, 'hubUrl');
  let hub: URL;
  try {
    hub = new URL(hubUrl);
  } catch {
    fail('hubUrl must be a URL.');
  }
  if (hub.protocol !== 'https:' && hub.hostname !== '127.0.0.1') fail('hubUrl must be https (or http on 127.0.0.1 for tests).');
  const agent = c.agent === undefined ? 'agy' : text(c.agent, 'agent');
  if (!AGENT.test(agent)) fail('agent must be one command name or path, with no spaces.');
  const sharedRaw = (c.shared ?? {}) as Record<string, unknown>;
  const shared = {
    runsPerDay: count(sharedRaw.runsPerDay, 'shared.runsPerDay', 1000),
    chfPerRun: typeof sharedRaw.chfPerRun === 'number' && sharedRaw.chfPerRun >= 0 && sharedRaw.chfPerRun <= 100 ? sharedRaw.chfPerRun : fail('shared.chfPerRun must be a number from 0 to 100.'),
  };
  if (c.quota !== undefined && (!c.quota || typeof c.quota !== 'object' || Array.isArray(c.quota))) fail('quota must be an object.');
  const quotaRaw = (c.quota ?? {}) as Record<string, unknown>;
  const everyMinutes = quotaRaw.everyMinutes ?? 15;
  if (typeof everyMinutes !== 'number' || !Number.isInteger(everyMinutes) || everyMinutes < 5 || everyMinutes > 240) fail('quota.everyMinutes must be a whole number from 5 to 240.');
  if (quotaRaw.enabled !== undefined && typeof quotaRaw.enabled !== 'boolean') fail('quota.enabled must be true or false.');
  const quota = { everyMinutes, enabled: quotaRaw.enabled ?? true };
  if (c.update !== undefined && (!c.update || typeof c.update !== 'object' || Array.isArray(c.update))) fail('update must be an object.');
  const updateRaw = (c.update ?? {}) as Record<string, unknown>;
  if (updateRaw.enabled !== undefined && typeof updateRaw.enabled !== 'boolean') fail('update.enabled must be true or false.');
  const remote = updateRaw.remote ?? 'origin';
  if (typeof remote !== 'string' || !REMOTE_NAME.test(remote)) fail('update.remote must be a git remote name like origin.');
  const branch = updateRaw.branch ?? 'playground';
  if (typeof branch !== 'string' || !BRANCH_NAME.test(branch)) fail('update.branch must be a git branch name like playground.');
  const checkEveryMinutes = updateRaw.checkEveryMinutes ?? 60;
  if (typeof checkEveryMinutes !== 'number' || !Number.isInteger(checkEveryMinutes) || checkEveryMinutes < 15 || checkEveryMinutes > 1440) fail('update.checkEveryMinutes must be a whole number from 15 to 1440.');
  const update = { enabled: updateRaw.enabled ?? true, remote, branch, checkEveryMinutes };
  if (!Array.isArray(c.seats) || c.seats.length === 0) fail('seats must list at least one seat.');
  if (c.seats.length > 8) fail('seats may list at most 8 seats.');
  const supervisorPort = port(c.port, 'port');
  const names = new Set<string>();
  const ports = new Set<number>([supervisorPort]);
  const seats = c.seats.map((s, i): SeatConfig => {
    const field = `seats[${i}]`;
    if (!s || typeof s !== 'object') fail(`${field} must be an object.`);
    const seat = s as Record<string, unknown>;
    const name = text(seat.name, `${field}.name`);
    if (!NAME_PATTERN.test(name)) fail(`${field}.name must be a hub name (lower case, digits, «-»).`);
    if (names.has(name)) fail(`${field}.name «${name}» is listed twice.`);
    names.add(name);
    const model = text(seat.model, `${field}.model`);
    if (!MODEL.test(model)) fail(`${field}.model must be a model name like gemini-4-neon-medium.`);
    const wake = seat.wake ?? 'addressed';
    if (wake !== 'all' && wake !== 'addressed') fail(`${field}.wake must be «all» or «addressed».`);
    const rooms = seat.rooms === undefined ? ['workshop'] : seat.rooms;
    if (!Array.isArray(rooms) || !rooms.length || !rooms.every((r) => typeof r === 'string' && ROOM.test(r))) fail(`${field}.rooms must list room ids.`);
    const consolePort = port(seat.consolePort, `${field}.consolePort`);
    if (seat.hubTools !== undefined && typeof seat.hubTools !== 'boolean') fail(`${field}.hubTools must be true or false.`);
    if (ports.has(consolePort)) fail(`${field}.consolePort ${consolePort} is already used.`);
    ports.add(consolePort);
    return {
      name,
      tokenFile: absolute(seat.tokenFile, `${field}.tokenFile`),
      model,
      runsPerDay: count(seat.runsPerDay, `${field}.runsPerDay`, 1000),
      wake,
      rooms: rooms as string[],
      consolePort,
      hubTools: typeof seat.hubTools === 'boolean' ? seat.hubTools : wake === 'all',
    };
  });
  return {
    hubUrl,
    checkout: absolute(c.checkout, 'checkout'),
    stateDir: absolute(c.stateDir, 'stateDir'),
    port: supervisorPort,
    agent,
    envFile: c.envFile === undefined ? null : absolute(c.envFile, 'envFile'),
    shared,
    quota,
    update,
    seats,
  };
}

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

/**
 * Reads a KEY=VALUE file (`export`, quotes and # comments allowed). GROK_* names are ignored, so
 * the file cannot change a seat's own settings. Values are never logged or returned in an error.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    if (!ENV_NAME.test(name) || name.startsWith('GROK_')) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[name] = value;
  }
  return out;
}

/** The env file's values, or none when there is no file. A file that can't be read is an error that names only the setting. */
export function loadEnvFile(cfg: SupervisorConfig, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): Record<string, string> {
  if (!cfg.envFile) return {};
  try {
    return parseEnvFile(read(cfg.envFile));
  } catch {
    throw new SupervisorConfigError('Could not read envFile.');
  }
}

/** Where one seat keeps its state, log and agent working folder. */
export function seatDir(cfg: SupervisorConfig, seat: SeatConfig): string {
  return join(cfg.stateDir, 'seats', seat.name);
}

/** The budget key file the seats read (GROK_BUDGET_KEY_FILE). */
export function budgetKeyFile(cfg: SupervisorConfig): string {
  return join(cfg.stateDir, 'budget.key');
}

/** Where the page key is kept across restarts (mode 600). */
export function pageKeyFile(cfg: SupervisorConfig): string {
  return join(cfg.stateDir, 'page.key');
}

/** The latest good quota reading (`{ at, rows, advice }`), mode 600. */
export function quotaFile(cfg: SupervisorConfig): string {
  return join(cfg.stateDir, 'quota.json');
}

/** HOME, PATH, USER, LANG and TMPDIR from the supervisor's own environment: all that is passed on from it. */
export function baseEnvironment(base: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['HOME', 'PATH', 'USER', 'LANG', 'TMPDIR']) {
    const value = base[key];
    if (value) env[key] = value;
  }
  return env;
}

/**
 * The environment a seat starts with. Only what connectors/grok needs, plus HOME, PATH, USER and
 * LANG from the supervisor's own environment, so nothing else (no other secret) is passed on.
 */
export function seatEnvironment(
  cfg: SupervisorConfig,
  seat: SeatConfig,
  base: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const dir = seatDir(cfg, seat);
  return {
    ...extra,
    ...baseEnvironment(base),
    GROK_HUB_URL: cfg.hubUrl,
    GROK_HUB_TOKEN_FILE: seat.tokenFile,
    GROK_ROOMS: seat.rooms.join(','),
    GROK_AGENT: `${cfg.agent} --model ${seat.model} acp`,
    // The checkout, so agy finds the repository (.git, GEMINI.md) and can read around a diff (Google, #2447).
    // Diffs land in reviews/<message id>.diff there, one file per message.
    GROK_AGENT_CWD: cfg.checkout,
    GROK_RUNS_PER_DAY: String(seat.runsPerDay),
    GROK_WAKE: seat.wake,
    GROK_HUB_TOOLS: seat.hubTools ? 'on' : 'off',
    GROK_STATE: join(dir, 'state.json'),
    GROK_LOG: join(dir, 'events.jsonl'),
    GROK_CONSOLE_PORT: String(seat.consolePort),
    GROK_BUDGET_URL: `http://127.0.0.1:${cfg.port}/budget`,
    GROK_BUDGET_KEY_FILE: budgetKeyFile(cfg),
    // The coordinator puts the shared plan quota on its hub status line; desks would only repeat it.
    ...(seat.wake === 'all' && cfg.quota.enabled ? { GROK_QUOTA_FILE: quotaFile(cfg) } : {}),
  };
}

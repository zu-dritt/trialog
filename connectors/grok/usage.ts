// The Google plan quota, read from `agy -p /usage`. Google documents no error text for a
// used-up plan, so a pause is decided only from this reading: any limit of the first model group at 0% waits until
// that line's printed refresh, and the latest refresh wins when several are at 0%. A reading
// we cannot parse never pauses by itself, and neither does an agy error. This parser stays
// in the grok connector. The supervisor's own reader (connectors/supervisor/quota.ts) can
// take it over later; the two should converge rather than grow a second copy.
import { spawn } from 'node:child_process';

/** How long one `agy -p /usage` may take. It is a local command; longer means it is stuck. */
export const USAGE_TIMEOUT_MS = 10_000;

export interface UsageOutput {
  code: number | null;
  stdout: string;
}

/** One limit line we could read: a remaining percent and the refresh printed beside it. */
export interface UsageLimit {
  /** The model group printed before the limit name, e.g. "Gemini Models". */
  group: string;
  /** 0–100, as printed. */
  remaining: number;
  /** Epoch ms of the printed refresh. Seconds are 0 when the line has none. */
  refreshAt: number;
  /** The refresh as printed, for the hub note. */
  refreshText: string;
}

export type UsageReading = { ok: true; limits: UsageLimit[] } | { ok: false };

export type UsageDecision =
  | { parsed: false }
  | { parsed: true; pause: { until: number; refreshText: string } | null };

const PERCENT = /(?<![\d.])(\d{1,3}(?:\.\d+)?) ?%/;
const CLOCK = /(\d{4})-(\d{2})-(\d{2})(?:\s+|T)(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|UTC|GMT|CEST|CET|[+-]\d{2}:?\d{2})(?![A-Za-z0-9])/i;
/** agy colours the table. A CSI sequence is not part of a limit. */
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** The zones agy has been seen to print, plus a numeric offset, which needs no guess. */
function offsetMinutes(zone: string): number | null {
  const name = zone.toUpperCase();
  if (name === 'Z' || name === 'UTC' || name === 'GMT') return 0;
  if (name === 'CET') return 60;
  if (name === 'CEST') return 120;
  const numeric = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
  if (!numeric) return null;
  const hours = Number(numeric[2]);
  const mins = Number(numeric[3]);
  if (hours > 14 || mins > 59) return null;
  return (numeric[1] === '-' ? -1 : 1) * (hours * 60 + mins);
}

const GROUP_END = /\s+·\s+|\s{2,}|\s+(?:five[- ]?hour|weekly|daily|hourly|monthly)\b|\s+limit\b/i;

/** The model group at the start of a limit line: the text before the limit name. */
function groupOf(line: string, percentAt: number): string {
  const head = line.slice(0, percentAt);
  const end = GROUP_END.exec(head);
  return (end ? head.slice(0, end.index) : head).trim().toLowerCase();
}

function limitIn(line: string): UsageLimit | null {
  const pct = PERCENT.exec(line);
  const clock = CLOCK.exec(line);
  if (!pct || !clock) return null;
  const remaining = Number(pct[1]);
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) return null;
  const offset = offsetMinutes(clock[7] ?? '');
  if (offset === null) return null;
  const year = Number(clock[1]);
  const month = Number(clock[2]);
  const day = Number(clock[3]);
  const hour = Number(clock[4]);
  const minute = Number(clock[5]);
  const second = clock[6] === undefined ? 0 : Number(clock[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const refreshAt = Date.UTC(year, month - 1, day, hour, minute, second) - offset * 60_000;
  const back = new Date(refreshAt + offset * 60_000);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
  const refreshText = clock[0].replace(/\s+/g, ' ').trim().slice(0, 80);
  return { group: groupOf(line, pct.index), remaining, refreshAt, refreshText };
}

/**
 * Limit lines in `agy -p /usage` output. Colour codes are removed first. A line counts only
 * when it has a remaining percent and a refresh time we can read. Anything else, including an
 * error sentence, is ignored. With no such line the reading is unusable and must not pause the seat.
 */
export function parseUsage(text: string): UsageReading {
  if (typeof text !== 'string') return { ok: false };
  const clean = text.replace(ANSI, '');
  if (!clean.trim()) return { ok: false };
  const limits: UsageLimit[] = [];
  for (const raw of clean.split(/\r?\n/)) {
    const limit = limitIn(raw.trim());
    if (limit) limits.push(limit);
  }
  return limits.length ? { ok: true, limits } : { ok: false };
}

/**
 * What the seat should do with one reading. A non-zero exit, a timeout (`code` null) or an
 * unusable reading does not pause. A limit at 0% pauses until its printed refresh, and the
 * latest of those refreshes wins. A refresh that has already passed does not pause.
 */
export function decideUsage(stdout: unknown, code: number | null, now: number): UsageDecision {
  if (code !== 0 || typeof stdout !== 'string') return { parsed: false };
  const reading = parseUsage(stdout);
  if (!reading.ok) return { parsed: false };
  // Only the first group counts: the seat's own model. Another group (for example
  // "Claude and GPT models") can be used up in the app without touching this seat.
  const own = reading.limits[0]?.group;
  let latest: UsageLimit | null = null;
  for (const limit of reading.limits) {
    if (limit.group !== own) continue;
    if (limit.remaining !== 0 || limit.refreshAt <= now) continue;
    if (!latest || limit.refreshAt > latest.refreshAt) latest = limit;
  }
  return { parsed: true, pause: latest ? { until: latest.refreshAt, refreshText: latest.refreshText } : null };
}

/** Posted once per pause, to the asker, when the plan reading says a limit is used up. */
export function planPauseNote(refreshText: string): string {
  return `The plan quota is used up until ${refreshText}, so I'll answer after that. The message is read and kept.`;
}

/** True when `command` is the agy binary, so `-p /usage` is that command and not some other tool. */
export function isAgyCommand(command: string): boolean {
  return /(?:^|[/\\])agy$/.test(command);
}

/**
 * Runs `<command> -p /usage` and keeps the text. The caller strips secrets from `env` first.
 * Stderr is drained and dropped, so a guessed error sentence never reaches the pause decision.
 * A timeout, a missing binary or a spawn error resolves with `code: null`, which does not pause.
 */
export function spawnUsage(command: string, env: NodeJS.ProcessEnv, timeoutMs: number = USAGE_TIMEOUT_MS): Promise<UsageOutput> {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout });
    };
    let child;
    try {
      child = spawn(command, ['-p', '/usage'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < 64_000) stdout += chunk;
    });
    child.stderr.on('data', () => {});
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

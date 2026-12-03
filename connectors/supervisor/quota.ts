// The plan quota the seats share: the agent prints it without a window, `<agent> -p /usage`
// (checked on agy 1.5.22, 2 Dec 2026). Parsing and advice are pure; reading never throws and
// never returns the agent's output, only the parsed rows or a short fixed reason.
import { execFile } from 'node:child_process';

export interface QuotaRow {
  /** The model group as printed, e.g. «Gemini Models». */
  group: string;
  limit: 'weekly' | 'five-hour';
  /** Percent remaining, 0–100. */
  remaining: number;
  /** The refresh time: as printed on a terminal («2026-12-02 11:21 CET»), or this Mac's local time («2026-12-02 11:21») for the piped ISO UTC form; null when none is given (a 1970 date). */
  refreshes: string | null;
}

/** One reading with its time, as kept by the supervisor and written to quota.json. */
export interface QuotaReading {
  at: string;
  rows: QuotaRow[];
  advice: string | null;
}

export type QuotaResult = { ok: true; rows: QuotaRow[] } | { ok: false; reason: string };

/** Under this many percent a limit counts as low. */
export const QUOTA_LOW_PERCENT = 20;
/** At this many percent (or less) a limit counts as used up. */
export const QUOTA_EMPTY_PERCENT = 0;
/** With a history: warn when the five-hour limit would be used up within this many minutes at the current pace. */
export const QUOTA_PACE_WARN_MINUTES = 60;
export const QUOTA_TIMEOUT_MS = 30_000;

// model group, two or more spaces, limit name, percent, the rest (refresh time).
// On a terminal the columns are padded with spaces; piped, they may be split by a tab.
const LINE = /^(\S.*?)(?:\s{2,}|\t)(\S.*?)\s+(\d{1,3}(?:\.\d+)?)\s*%\s*(.*)$/;
const GROUP = /^[\p{L}\p{N} ._/()+-]{1,60}$/u;
const REFRESH = /^\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?(?: [A-Za-z0-9+:-]{1,9})?$/;
// Piped (which is how the supervisor reads it), agy prints the refresh as ISO UTC: «2026-12-02T10:21:36Z».
const ISO_UTC = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d))?(?:\.\d+)?Z$/;
const two = (n: number): string => String(n).padStart(2, '0');

/** «2026-12-02 11:21»: the wall-clock time of this Mac, which is also where the page is read. */
export function localMinute(at: Date): string {
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** The refresh text to keep: the terminal form as printed, the ISO UTC form as local time, null for 1970 or anything else. */
function refreshOf(text: string, local: (at: Date) => string): string | null {
  if (text.startsWith('1970-')) return null;
  if (REFRESH.test(text)) return text;
  const iso = ISO_UTC.exec(text);
  if (!iso) return null;
  const [month, day, hour, minute, second] = [Number(iso[2]), Number(iso[3]), Number(iso[4]), Number(iso[5]), Number(iso[6] ?? 0)];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const at = new Date(Date.UTC(Number(iso[1]), month - 1, day, hour, minute, second));
  // 31 February would roll over into March: a date that is not on the calendar is no refresh time.
  if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return null;
  return local(at);
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** Reads the rows out of the `/usage` text. Lines it does not know are skipped; no row means «unknown». */
export function parseQuota(text: string, local: (at: Date) => string = localMinute): QuotaRow[] {
  const rows: QuotaRow[] = [];
  for (const raw of String(text).replace(ANSI, '').split(/\r?\n/)) {
    const m = LINE.exec(raw.trim());
    if (!m) continue;
    const [, group, name, percent, rest] = m;
    const limit = /five[\s-]*hour/i.test(name) ? 'five-hour' : /week/i.test(name) ? 'weekly' : null;
    const remaining = Number(percent);
    if (!limit || !GROUP.test(group) || !(remaining >= 0 && remaining <= 100)) continue;
    const refresh = rest.trim();
    rows.push({ group, limit, remaining, refreshes: refreshOf(refresh, local) });
  }
  return rows;
}

/** The two limits of the group the seats use: the first group in the output. */
export function seatLimits(rows: readonly QuotaRow[]): { fiveHour: QuotaRow | null; weekly: QuotaRow | null } {
  const mine = rows.filter((r) => r.group === rows[0]?.group);
  return { fiveHour: mine.find((r) => r.limit === 'five-hour') ?? null, weekly: mine.find((r) => r.limit === 'weekly') ?? null };
}

/** A reading older than this is left out of the hub's status line: the supervisor reads every 15 minutes by default. */
export const QUOTA_HUB_STALE_MINUTES = 60;

const percentOf = (row: unknown): number | null => {
  const remaining = (row as { remaining?: unknown } | null)?.remaining;
  return typeof remaining === 'number' && remaining >= 0 && remaining <= 100 ? Math.round(remaining) : null;
};

/**
 * The quota as the coordinator seat puts it on its hub status line: «5 h: 72 % left · week: 90 % left».
 * `reading` is the parsed <stateDir>/quota.json. Only numbers and fixed words cross to the hub: no model
 * group, no refresh time, no advice. Null for anything that is not a fresh reading with at least one limit.
 */
export function quotaStatusText(reading: unknown, now: number): string | null {
  if (!reading || typeof reading !== 'object') return null;
  const { at, rows } = reading as { at?: unknown; rows?: unknown };
  const taken = typeof at === 'string' ? Date.parse(at) : NaN;
  // Not stale, and not from a clock far ahead.
  if (!Number.isFinite(taken) || now - taken > QUOTA_HUB_STALE_MINUTES * 60_000 || taken - now > 5 * 60_000) return null;
  if (!Array.isArray(rows)) return null;
  const valid = rows.filter((r): r is QuotaRow => !!r && typeof r === 'object' && typeof r.group === 'string' && (r.limit === 'weekly' || r.limit === 'five-hour') && percentOf(r) !== null);
  const { fiveHour, weekly } = seatLimits(valid);
  const parts = [
    fiveHour ? `5 h: ${percentOf(fiveHour)} % left` : null,
    weekly ? `week: ${percentOf(weekly)} % left` : null,
  ].filter((p): p is string => p !== null);
  return parts.length ? parts.join(' · ') : null;
}

function until(row: QuotaRow): string {
  return row.refreshes ? ` until ${row.refreshes}` : '';
}

/**
 * One short line of guidance for the group the seats use, or null when there is nothing to say.
 * `history` is optional: recent readings, oldest first, the current one last. With it, a fast
 * pace on the five-hour limit is named before the limit is low.
 */
export function quotaAdvice(rows: readonly QuotaRow[], history: readonly Pick<QuotaReading, 'at' | 'rows'>[] = []): string | null {
  const { fiveHour, weekly } = seatLimits(rows);
  if (fiveHour && fiveHour.remaining <= QUOTA_EMPTY_PERCENT) return `used up${until(fiveHour)}`;
  if (weekly && weekly.remaining <= QUOTA_EMPTY_PERCENT) return `weekly limit used up${until(weekly)}`;
  if (fiveHour && fiveHour.remaining < QUOTA_LOW_PERCENT) return `low: seats will pause${until(fiveHour)}`;
  if (weekly && weekly.remaining < QUOTA_LOW_PERCENT) return 'weekly limit low';
  if (fiveHour && fiveHour.refreshes && history.length >= 2) {
    // The pace since the oldest reading of the same five-hour window (same refresh time).
    const last = history[history.length - 1];
    const first = history.find((h) => seatLimits(h.rows).fiveHour?.refreshes === fiveHour.refreshes);
    const before = first ? seatLimits(first.rows).fiveHour : null;
    const minutes = first ? (Date.parse(last.at) - Date.parse(first.at)) / 60_000 : 0;
    const spent = before ? before.remaining - fiveHour.remaining : 0;
    if (minutes > 0 && spent > 0) {
      const left = Math.round((fiveHour.remaining / spent) * minutes);
      if (left <= QUOTA_PACE_WARN_MINUTES) return `at this pace the five-hour limit is used up in about ${left} min`;
    }
  }
  return null;
}

/** Runs one command with no shell and gives its stdout. Rejects on a start error, a non-zero exit or the timeout. */
export type QuotaRun = (command: string, args: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<string>;

const runExecFile: QuotaRun = (command, args, opts) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, timeout: opts.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'utf8' },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    // No input: an agent that reads stdin with -p must not wait for it.
    child.stdin?.end();
  });

export interface ReadQuotaOptions {
  /** Where the agent runs: the supervisor's stateDir. */
  cwd: string;
  /** The minimal environment (HOME, PATH, USER, LANG, TMPDIR), without the envFile values. */
  env: Record<string, string>;
  timeoutMs?: number;
  run?: QuotaRun;
}

/**
 * Runs `<agent> -p /usage` and parses it. Never throws. A failure gives a short fixed reason,
 * never the agent's output or an error message (either could hold something private).
 */
export async function readQuota(agent: string, opts: ReadQuotaOptions): Promise<QuotaResult> {
  const timeoutMs = opts.timeoutMs ?? QUOTA_TIMEOUT_MS;
  let stdout: string;
  try {
    stdout = await (opts.run ?? runExecFile)(agent, ['-p', '/usage'], { cwd: opts.cwd, env: opts.env, timeoutMs });
  } catch (e) {
    const err = (e ?? {}) as { code?: unknown; killed?: unknown; signal?: unknown };
    if (err.killed === true || err.signal === 'SIGKILL') return { ok: false, reason: `no answer within ${Math.round(timeoutMs / 1000)} s` };
    if (typeof err.code === 'number') return { ok: false, reason: `the agent exited with ${err.code}` };
    if (typeof err.code === 'string' && /^[A-Z_]{1,40}$/.test(err.code)) return { ok: false, reason: `could not run the agent (${err.code})` };
    return { ok: false, reason: 'could not run the agent' };
  }
  let rows: QuotaRow[];
  try {
    rows = parseQuota(stdout);
  } catch {
    rows = [];
  }
  return rows.length ? { ok: true, rows } : { ok: false, reason: 'no quota lines in the output' };
}

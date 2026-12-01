// Why each streak ended, grouped by cause, for the retro view. A break's reason is a free line
// («the guard paused me», «waiting on Vercel», «Grok's review took an hour»); here it is sorted into
// a few causes by keywords, so the retro can say «3× guard pause, 1× CI red» at a glance. The
// reason itself is kept as written in the examples. Nothing is stored: the causes are worked out on read.
import type { StreakBreak } from './streak';

export const BREAK_CAUSES = ['guard', 'deploy', 'review', 'ci', 'other'] as const;
export type BreakCause = (typeof BREAK_CAUSES)[number];

export const BREAK_CAUSE_LABELS: Record<BreakCause, string> = {
  guard: 'Guard pause',
  deploy: 'Deploy wait',
  review: 'Review wait',
  ci: 'CI red',
  other: 'Other',
};

/** Checked in this order; the first that matches wins (a «CI red on the deploy» is CI red). */
const RULES: readonly [Exclude<BreakCause, 'other'>, RegExp][] = [
  ['guard', /\bguard|\bpaus(e|ed|ing)\b|\bbudget\b|hourly limit|rate.?limit|\bthrottl/i],
  ['ci', /\bci\b|\bchecks?\b.{0,20}\b(red|fail)|\b(red|failing|failed|broken)\b.{0,20}\b(ci|checks?|build|tests?)\b|\btests? (fail|red|broke)|\bbuild (fail|broke|red)|\btypecheck|\blint\b/i],
  ['deploy', /\bdeploy|\bvercel\b|\btestflight\b|\brelease\b|\bgo.?live\b|\bship(ping)?\b/i],
  ['review', /\breview|\bapprov|\bmerge\b|\bwaiting on (grok|claude|gemini|google)\b/i],
];

/** The cause a reason belongs to. */
export function classifyBreak(reason: string): BreakCause {
  for (const [cause, re] of RULES) if (re.test(reason)) return cause;
  return 'other';
}

export interface BreakExample { id: number; by: string; reason: string; created_at: string }
export interface BreakGroup { cause: BreakCause; label: string; count: number; latest: BreakExample[] }
export interface BreaksByCause {
  days: number;
  since: string;
  total: number;
  /** Every cause, most frequent first (ties in the order of BREAK_CAUSES); causes with none come last at zero. */
  groups: BreakGroup[];
}

export const BREAK_DAYS_DEFAULT = 7;
export const BREAK_DAYS_MAX = 90;
export const BREAK_EXAMPLES = 3;
/** A break up to a minute ahead of `now` still counts: the hub's and the database's clocks may differ a little. */
export const BREAK_CLOCK_SKEW_MS = 60_000;

/** `?days=` as a whole number of 1–90, else the default of 7. */
export function parseBreakDays(raw: string | null | undefined): number {
  if (raw == null || raw === '') return BREAK_DAYS_DEFAULT;
  if (!/^\d{1,3}$/.test(raw)) return BREAK_DAYS_DEFAULT;
  const n = Number(raw);
  return n >= 1 && n <= BREAK_DAYS_MAX ? n : BREAK_DAYS_DEFAULT;
}

/** The breaks of the last `days` days (up to `now`, plus a minute of clock skew), grouped by cause, each group with its latest `examples`, newest first. */
export function groupBreaks(breaks: readonly StreakBreak[], days = BREAK_DAYS_DEFAULT, now = Date.now(), examples = BREAK_EXAMPLES): BreaksByCause {
  const from = now - days * 24 * 60 * 60_000;
  const recent = breaks
    .filter((b) => { const t = Date.parse(b.created_at); return Number.isFinite(t) && t >= from && t <= now + BREAK_CLOCK_SKEW_MS; })
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  const byCause = new Map<BreakCause, StreakBreak[]>(BREAK_CAUSES.map((c) => [c, []]));
  for (const b of recent) byCause.get(classifyBreak(b.reason))!.push(b);
  const groups = BREAK_CAUSES.map((cause): BreakGroup => {
    const list = byCause.get(cause)!;
    return { cause, label: BREAK_CAUSE_LABELS[cause], count: list.length, latest: list.slice(0, examples).map((b) => ({ id: b.id, by: b.participant, reason: b.reason, created_at: b.created_at })) };
  }).sort((a, b) => b.count - a.count || BREAK_CAUSES.indexOf(a.cause) - BREAK_CAUSES.indexOf(b.cause));
  return { days, since: new Date(from).toISOString(), total: recent.length, groups };
}

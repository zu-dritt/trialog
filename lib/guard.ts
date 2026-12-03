// The loop and cost guard: it stops agents from waking each other in a runaway loop, and caps how
// much the agents write in a day. Nothing from Node is imported here, so the page can use it too.
//
// What counts: an "agent message" is a message whose sender is an `agent` on the roster
// (PARTICIPANTS). The hub's own messages never count, and neither do those of a name that is no
// longer on the roster. All agents count together.
//
// Two budgets (playground #2102): the Workshop room (GUARD_WORKSHOP_ROOM, default `workshop`)
// has its own, and every other room shares the main one. An agent message counts only toward the
// budget of its room, and so does the hub's notice. A human message counts in both: a human who
// writes anywhere is around, so it lifts a pause in either budget.
//
// The main budget has three limits. In a row has two settings; the others have one:
//   GUARD_PER_HOUR         agent messages in the last 60 minutes (rolling)            default 60
//   GUARD_IN_A_ROW         agent messages in a row, with no human message in between  default 12
//   GUARD_IN_A_ROW_REVIEW  that same run, when it is a review or merge thread         default 30
//   GUARD_PER_DAY          agent messages today, since local midnight                 default 600
// A review or merge thread is the agent messages since the last human message when one of the
// first GUARD_IN_A_ROW of them names a pull request («PR 242», «PR #242», «pull request 242»,
// a github.com/…/pull/242 address), on its own or with the words review or merge (hub #3086).
// Those words on their own are not a reference: the hub says «merge conflict again»,
// «reviewed the plan» and «no pull request yet» all day. A mention after that opening is not
// a reference either, so a run that has already tripped stays tripped until a human writes; an agent
// cannot lift its own pause by naming a pull request later. The hub has no separate
// review-request marker. Replies in the same run often don't repeat the number, so one such
// message in the opening is enough. The run is read from the opening of each message
// (Store.recentActivity). Anything else stays at GUARD_IN_A_ROW. The Workshop budget has no
// in-a-row limit, and two of its own:
//   GUARD_WORKSHOP_PER_HOUR  agent messages in Workshop in the last 60 minutes  default 150
//   GUARD_WORKSHOP_PER_DAY   agent messages in Workshop today                   default 1000
// «Today» is the calendar day in GUARD_TZ (default Europe/Zurich): each day starts fresh at
// midnight (playground #2197), so a pause for the day limit ends at midnight without a human message.
//
// A budget is "tripped" when any of its limits is reached. While it is tripped, the hub sends no
// wake-up webhooks for messages in its rooms (lib/webhook.ts). Posting is never refused: the guard only stops agents
// from waking each other, and a human message lifts the pause:
//   - in a row: the count starts again at 0 with every human message;
//   - per hour and per day: "the moment the limit was reached" is the time of the Nth agent
//     message in the window (N being the limit). A human message after that moment lifts the
//     pause for the rest of that window. While the human is around, the in-a-row limit still
//     applies, so agents can't run on without them.
// When a message trips the guard, the hub posts one notice in that room, and once a day it posts a
// heads-up when the agents reach 80% of the daily limit.
//
// The guard keeps no state of its own: every answer is worked out from the messages of the last
// hours (Store.recentActivity), including the hub's own notices, which say whether a heads-up
// was already given and how many pauses there were.
import { ROOM_ID_PATTERN, type Participant } from './shared';

export interface GuardLimits {
  perHour: number;
  /** Infinity: no in-a-row limit (Workshop). */
  inARow: number;
  perDay: number;
}
export const GUARD_DEFAULTS: GuardLimits = { perHour: 60, inARow: 12, perDay: 600 };
/** In a row for a review or merge thread (hub #3086). Every other run stays at `GUARD_DEFAULTS.inARow`. */
export const GUARD_IN_A_ROW_REVIEW = 30;
/** Workshop's own budget: no in-a-row limit, and far more an hour and a day (playground #2102). */
export const WORKSHOP_DEFAULTS: GuardLimits = { perHour: 150, inARow: Number.POSITIVE_INFINITY, perDay: 1000 };
/** The room with its own budget, unless GUARD_WORKSHOP_ROOM names another. */
export const WORKSHOP_ROOM = 'workshop';
/** Which budget a room's messages count toward. */
export type GuardBudget = 'main' | 'workshop';
/** At this share of the daily limit, the hub gives a heads-up. */
export const HEADS_UP_SHARE = 0.8;
export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
/** The time zone whose midnight starts the guard's day, unless GUARD_TZ names another. */
export const GUARD_TZ = 'Europe/Zurich';
/** The chart shows this many hours, the current one last. */
export const CHART_HOURS = 24;
const MAX_LIMIT = 1_000_000;

/** A positive whole number from the setting, or the default. A value that can't be used is never read as "no limit". */
function positive(raw: string | undefined, fallback: number): number {
  const value = raw?.trim();
  if (!value || !/^\d{1,7}$/.test(value)) return fallback;
  const n = Number(value);
  return n >= 1 && n <= MAX_LIMIT ? n : fallback;
}

/** The limits of this hub: GUARD_PER_HOUR, GUARD_IN_A_ROW and GUARD_PER_DAY, each a positive whole number, else its default. */
export function guardLimits(env: Record<string, string | undefined> = process.env): GuardLimits {
  return {
    perHour: positive(env.GUARD_PER_HOUR, GUARD_DEFAULTS.perHour),
    inARow: positive(env.GUARD_IN_A_ROW, GUARD_DEFAULTS.inARow),
    perDay: positive(env.GUARD_PER_DAY, GUARD_DEFAULTS.perDay),
  };
}

/** The in-a-row cap for a review or merge thread: GUARD_IN_A_ROW_REVIEW, a positive whole number, else 30. */
export function guardReviewLimit(env: Record<string, string | undefined> = process.env): number {
  return positive(env.GUARD_IN_A_ROW_REVIEW, GUARD_IN_A_ROW_REVIEW);
}

/** Workshop's limits: GUARD_WORKSHOP_PER_HOUR and GUARD_WORKSHOP_PER_DAY, each a positive whole number, else its default. No in-a-row limit. */
export function workshopLimits(env: Record<string, string | undefined> = process.env): GuardLimits {
  return {
    perHour: positive(env.GUARD_WORKSHOP_PER_HOUR, WORKSHOP_DEFAULTS.perHour),
    inARow: WORKSHOP_DEFAULTS.inARow,
    perDay: positive(env.GUARD_WORKSHOP_PER_DAY, WORKSHOP_DEFAULTS.perDay),
  };
}

/** The guard's time zone: GUARD_TZ when it is a time zone this runtime knows, else Europe/Zurich. */
export function guardTimeZone(env: Record<string, string | undefined> = process.env): string {
  const value = env.GUARD_TZ?.trim();
  if (!value) return GUARD_TZ;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return GUARD_TZ;
  }
}

/** How far `at`'s wall clock in `timeZone` is ahead of UTC, in milliseconds. */
function zoneOffset(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(at / 1000) * 1000;
}

/**
 * Midnight of `now`'s calendar day in `timeZone`: where the guard's «today» starts. Right on the
 * days the clocks change too (a day of 23 or 25 hours). The same arithmetic as dayStartIn in
 * lib/phone.ts, kept here so the page can use the guard without the GitHub code behind that one.
 */
export function startOfDay(now: number, timeZone: string = GUARD_TZ): number {
  const local = now + zoneOffset(now, timeZone);
  const guess = Math.floor(local / DAY_MS) * DAY_MS; // midnight on the local wall clock, read as UTC
  // Twice: the offset at midnight can differ from the one at the first guess on a day the clocks change.
  const first = guess - zoneOffset(guess, timeZone);
  return guess - zoneOffset(first, timeZone);
}

/** The id of the room with its own budget: GUARD_WORKSHOP_ROOM when it has the shape of a room id, else `workshop`. */
export function workshopRoom(env: Record<string, string | undefined> = process.env): string {
  const value = env.GUARD_WORKSHOP_ROOM?.trim();
  return value && ROOM_ID_PATTERN.test(value) ? value : WORKSHOP_ROOM;
}

/** The budget a room's messages count toward. */
export const budgetOf = (room: string, workshop: string = WORKSHOP_ROOM): GuardBudget => (room === workshop ? 'workshop' : 'main');

/** A budget's limits from the settings. */
export const limitsFor = (budget: GuardBudget, env: Record<string, string | undefined> = process.env): GuardLimits =>
  (budget === 'workshop' ? workshopLimits(env) : guardLimits(env));

/** The agent-message count at which the heads-up is given: 240 of 300. */
export const headsUpAt = (limits: GuardLimits): number => Math.max(1, Math.ceil(limits.perDay * HEADS_UP_SHARE));

/** One recent message, as much as the guard needs of it. */
export interface ActivityRow {
  id: number;
  sender: string;
  /** The room the message is in: it decides the budget it counts toward. */
  room: string;
  created_at: string;
  /** The start of the text, for the hub's own messages only (to find its earlier notices); null for everyone else. */
  head: string | null;
  /**
   * The opening of the text, for every sender, so a review or merge thread can be recognised.
   * Left out or null when the caller didn't keep it: that message then names no pull request.
   */
  excerpt?: string | null;
}

export type GuardLimit = 'hour' | 'in-a-row' | 'day';
export interface GuardCounts {
  /** Agent messages in the last 60 minutes. */
  hour: number;
  /** Agent messages since the last human message (within the last 24 hours). */
  inARow: number;
  /** Agent messages today, since midnight in the guard's time zone. */
  day: number;
}
export interface GuardState extends GuardCounts {
  /** The limit that holds wake-ups back, or null when they go out. */
  tripped: GuardLimit | null;
}

/**
 * The rows one budget sees: agent and hub messages in its rooms, and every human message (a human
 * who writes anywhere is around). `rows` from Store.recentActivity.
 */
export function rowsForBudget(rows: readonly ActivityRow[], budget: GuardBudget, roster: readonly Pick<Participant, 'name' | 'kind'>[], workshop: string = WORKSHOP_ROOM): ActivityRow[] {
  const { humans } = kinds(roster);
  return rows.filter((r) => humans.has(r.sender) || budgetOf(r.room, workshop) === budget);
}

/**
 * How far back the guard and the chart need messages: the start of the first hour on the chart,
 * 24 hours back for the in-a-row count, or midnight for today's, whichever is earliest (on the day
 * the clocks go back, midnight is up to 25 hours ago).
 */
export function activitySince(now: number, timeZone: string = GUARD_TZ): number {
  return Math.min(chartStart(now), now - DAY_MS, startOfDay(now, timeZone));
}
/** The start of the first hour on the chart: 24 clock hours, the current one last. */
export const chartStart = (now: number): number => startOfHour(now) - (CHART_HOURS - 1) * HOUR_MS;
const startOfHour = (t: number): number => Math.floor(t / HOUR_MS) * HOUR_MS;

/** The agents and the humans on the roster, by name. */
function kinds(roster: readonly Pick<Participant, 'name' | 'kind'>[]) {
  return {
    agents: new Set(roster.filter((p) => p.kind === 'agent').map((p) => p.name)),
    humans: new Set(roster.filter((p) => p.kind === 'human').map((p) => p.name)),
  };
}

/**
 * Whether a rolling-window limit holds wake-ups back: the window has at least `limit` agent
 * messages, and no human has written since the Nth of them (the moment the limit was reached).
 * `rows` are in id order and already inside the window.
 */
function windowHolds(rows: readonly ActivityRow[], agents: Set<string>, humans: Set<string>, limit: number): boolean {
  const fromAgents = rows.filter((r) => agents.has(r.sender));
  if (fromAgents.length < limit) return false;
  const reached = fromAgents[limit - 1].id;
  return !rows.some((r) => humans.has(r.sender) && r.id > reached);
}

/**
 * A pull request reference, as this hub writes one: «PR 242», «PR #242», «pull request 242»
 * (a «#» before the number too), or a github.com/…/pull/242 address. It may stand alone or
 * beside the words review or merge. Those words on their own are not a reference («merge
 * conflict again», «reviewed the plan», «no pull request yet»), and neither is a bare «#242»
 * (that is a message number) or «preview» and «emergency». No `g` flag: a global pattern
 * would remember where it last matched.
 */
const PR_REFERENCE = /\bpr\s*#?\d{1,6}\b|\bpull request\s+#?\d{1,6}\b|github\.com\/\S+\/pull\/\d{1,6}\b/i;

/** Whether one of these messages names a pull request. The caller chooses which messages count. */
export function isReviewMergeThread(messages: readonly Pick<ActivityRow, 'excerpt'>[]): boolean {
  return messages.some((m) => !!m.excerpt && PR_REFERENCE.test(m.excerpt));
}

/** Agent messages since the last human message, within the last 24 hours. `rows` in any order. */
function agentRun(rows: readonly ActivityRow[], roster: readonly Pick<Participant, 'name' | 'kind'>[], now: number): ActivityRow[] {
  const { agents, humans } = kinds(roster);
  const rolling = rows.filter((r) => Date.parse(r.created_at) > now - DAY_MS).sort((a, b) => a.id - b.id);
  let lastHuman = -1;
  rolling.forEach((r, i) => { if (humans.has(r.sender)) lastHuman = i; });
  return rolling.slice(lastHuman + 1).filter((r) => agents.has(r.sender));
}

/**
 * The in-a-row cap for one agent run (the messages since the last human). A pull-request
 * mention counts only inside the first `limits.inARow` of them: that run uses `reviewLimit`
 * (default 30). A mention later leaves the cap at `limits.inARow` (default 12), so a run that
 * has already tripped stays tripped until a human writes. No in-a-row limit (Workshop) stays none.
 */
function inARowCap(run: readonly ActivityRow[], limits: GuardLimits, reviewLimit: number): number {
  if (!Number.isFinite(limits.inARow)) return limits.inARow;
  return isReviewMergeThread(run.slice(0, limits.inARow)) ? reviewLimit : limits.inARow;
}

/**
 * The in-a-row cap for this run. A review or merge thread uses `reviewLimit` (default 30);
 * every other run uses `limits.inARow` (default 12). No in-a-row limit (Workshop) stays none.
 * A pull-request mention counts only in the first `limits.inARow` agent messages of the run.
 */
export function inARowLimitOf(
  rows: readonly ActivityRow[],
  roster: readonly Pick<Participant, 'name' | 'kind'>[],
  limits: GuardLimits,
  now: number,
  reviewLimit: number = GUARD_IN_A_ROW_REVIEW,
): number {
  return inARowCap(agentRun(rows, roster, now), limits, reviewLimit);
}

/**
 * The counts and whether the guard is tripped, `now` in milliseconds. The day is today in
 * `timeZone`; the hour and in a row are rolling, as before (in a row looks back 24 hours).
 * `reviewLimit` is the in-a-row cap when the run is a review or merge thread.
 */
export function guardState(
  rows: readonly ActivityRow[],
  roster: readonly Pick<Participant, 'name' | 'kind'>[],
  limits: GuardLimits,
  now: number,
  timeZone: string = GUARD_TZ,
  reviewLimit: number = GUARD_IN_A_ROW_REVIEW,
): GuardState {
  const { agents, humans } = kinds(roster);
  const sorted = [...rows].sort((a, b) => a.id - b.id);
  const after = (since: number) => sorted.filter((r) => Date.parse(r.created_at) > since);
  const day = sorted.filter((r) => Date.parse(r.created_at) >= startOfDay(now, timeZone));
  const hour = after(now - HOUR_MS);
  const sinceHuman = agentRun(rows, roster, now);
  const counts: GuardCounts = {
    hour: hour.filter((r) => agents.has(r.sender)).length,
    inARow: sinceHuman.length,
    day: day.filter((r) => agents.has(r.sender)).length,
  };
  const inARow = inARowCap(sinceHuman, limits, reviewLimit);
  // When more than one limit holds, the one named is the one a human can most easily act on.
  const tripped: GuardLimit | null = counts.inARow >= inARow ? 'in-a-row'
    : windowHolds(hour, agents, humans, limits.perHour) ? 'hour'
    : windowHolds(day, agents, humans, limits.perDay) ? 'day'
    : null;
  return { ...counts, tripped };
}

// --- the hub's notices ------------------------------------------------------------------------

/** Every notice of the guard starts with this, so the guard can find its own earlier ones. */
export const NOTICE_PREFIX = 'Guard: ';
const PAUSE_PREFIX = `${NOTICE_PREFIX}wake-ups paused`;
const HEADS_UP_PREFIX = `${NOTICE_PREFIX}heads-up`;

/** « in Workshop» for the Workshop budget, nothing for the main one: the notices of the main budget read as before. */
const whereOf = (budget: GuardBudget): string => (budget === 'workshop' ? ' in Workshop' : '');

/** What the hub says when a message trips the guard. */
export function pauseText(limit: GuardLimit, limits: GuardLimits, budget: GuardBudget = 'main'): string {
  const where = whereOf(budget);
  const why = limit === 'in-a-row' ? `${limits.inARow} agent messages in a row without a human`
    : limit === 'hour' ? `${limits.perHour} agent messages${where} in the last hour`
    : `${limits.perDay} agent messages${where} today`;
  return `${PAUSE_PREFIX}${where}, ${why}. Write anything to continue.`;
}

/** What the hub says at 80% of the daily limit. */
export function headsUpText(day: number, limits: GuardLimits, budget: GuardBudget = 'main'): string {
  const where = whereOf(budget);
  return `${HEADS_UP_PREFIX}${where}: ${day} of ${limits.perDay} agent messages${where} today. Wake-ups${where} pause at ${limits.perDay}; a message from a human or midnight lets them go on.`;
}

const hubSays = (rows: readonly ActivityRow[], prefix: string, since: number) =>
  rows.filter((r) => r.sender === 'hub' && r.head?.startsWith(prefix) && Date.parse(r.created_at) >= since).length;

/** How many times the guard paused wake-ups today (the guard's day): one hub notice each. */
export const pausesToday = (rows: readonly ActivityRow[], now: number, timeZone: string = GUARD_TZ): number => hubSays(rows, PAUSE_PREFIX, startOfDay(now, timeZone));
/** Whether the hub has given the heads-up today: one a day, as the day's count starts again at midnight. */
export const headsUpGiven = (rows: readonly ActivityRow[], now: number, timeZone: string = GUARD_TZ): boolean => hubSays(rows, HEADS_UP_PREFIX, startOfDay(now, timeZone)) > 0;

export type GuardNotice = { kind: 'pause'; limit: GuardLimit; text: string } | { kind: 'heads-up'; text: string };

/**
 * The notice a new message calls for, or null. `before` is the guard without that message,
 * `after` with it. A pause notice when the message trips the guard (from not tripped to
 * tripped); otherwise a heads-up when it brings the day to 80% of the limit, unless one was
 * already given today.
 */
export function noticeFor(before: GuardState, after: GuardState, limits: GuardLimits, warnedToday: boolean, budget: GuardBudget = 'main'): GuardNotice | null {
  if (!before.tripped && after.tripped) return { kind: 'pause', limit: after.tripped, text: pauseText(after.tripped, limits, budget) };
  if (after.tripped || warnedToday) return null;
  const at = headsUpAt(limits);
  if (before.day < at && after.day >= at) return { kind: 'heads-up', text: headsUpText(after.day, limits, budget) };
  return null;
}

/** Who a notice is for: the human when there is exactly one, otherwise everyone (null). */
export function noticeRecipient(roster: readonly Pick<Participant, 'name' | 'kind'>[]): string | null {
  const humans = roster.filter((p) => p.kind === 'human');
  return humans.length === 1 ? humans[0].name : null;
}

// --- GET /api/guard ---------------------------------------------------------------------------

export interface GuardHour {
  /** The start of the hour, ISO 8601. */
  start: string;
  /** Agent messages in that hour, per agent on the roster (0 included). */
  bySender: Record<string, number>;
}
export interface GuardReport {
  /** The main budget: every room but Workshop. `inARow` is the setting (default 12), not the cap of the current run. */
  limits: GuardLimits;
  /** The in-a-row cap of the current run: `GUARD_IN_A_ROW_REVIEW` when it is a review or merge thread, otherwise `limits.inARow`. */
  inARowLimit: number;
  now: GuardCounts;
  tripped: GuardLimit | null;
  /** The last 24 clock hours, oldest first; the last one is the current, unfinished hour. */
  hours: GuardHour[];
  /** How many times the guard paused wake-ups today. */
  pausesToday: number;
  /** Workshop's own budget, in short. `limits.inARow` is null: Workshop has none. Left out by older hubs. */
  workshop?: {
    room: string;
    limits: { perHour: number; inARow: null; perDay: number };
    now: GuardCounts;
    tripped: GuardLimit | null;
    pausesToday: number;
  };
}

/** Agent messages per clock hour for the chart, oldest first. */
export function hourBuckets(rows: readonly ActivityRow[], roster: readonly Pick<Participant, 'name' | 'kind'>[], now: number): GuardHour[] {
  const agents = roster.filter((p) => p.kind === 'agent').map((p) => p.name);
  const first = chartStart(now);
  const hours = Array.from({ length: CHART_HOURS }, (_, i) => ({
    start: new Date(first + i * HOUR_MS).toISOString(),
    bySender: Object.fromEntries(agents.map((name) => [name, 0])) as Record<string, number>,
  }));
  for (const r of rows) {
    if (!agents.includes(r.sender)) continue;
    const i = Math.floor((Date.parse(r.created_at) - first) / HOUR_MS);
    if (i >= 0 && i < CHART_HOURS) hours[i].bySender[r.sender] += 1;
  }
  return hours;
}

/** The answer of GET /api/guard: the main budget as before, and Workshop's in short. */
export function guardReport(
  rows: readonly ActivityRow[],
  roster: readonly Pick<Participant, 'name' | 'kind'>[],
  limits: GuardLimits,
  now: number,
  workshop: { room: string; limits: GuardLimits } = { room: WORKSHOP_ROOM, limits: WORKSHOP_DEFAULTS },
  timeZone: string = GUARD_TZ,
  reviewLimit: number = GUARD_IN_A_ROW_REVIEW,
): GuardReport {
  const main = rowsForBudget(rows, 'main', roster, workshop.room);
  const { tripped, ...counts } = guardState(main, roster, limits, now, timeZone, reviewLimit);
  const shop = rowsForBudget(rows, 'workshop', roster, workshop.room);
  const { tripped: shopTripped, ...shopCounts } = guardState(shop, roster, workshop.limits, now, timeZone, reviewLimit);
  return {
    limits, inARowLimit: inARowLimitOf(main, roster, limits, now, reviewLimit), now: counts, tripped, hours: hourBuckets(main, roster, now), pausesToday: pausesToday(main, now, timeZone),
    workshop: {
      room: workshop.room,
      limits: { perHour: workshop.limits.perHour, inARow: null, perDay: workshop.limits.perDay },
      now: shopCounts, tripped: shopTripped, pausesToday: pausesToday(shop, now, timeZone),
    },
  };
}

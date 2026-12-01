// Paging (roadmap card «iPhone paging»): the hub, not the agent, sets how loud a push is.
// - urgent: something is down. Breaks through Focus, chime «alarm».
// - needs-you: a decision or a wait is blocked on a human. Time-sensitive, chime «knock». A decision
//   card addressed to a human is one (card rm_64834d23d06f4952): only their answer moves it.
// - normal: a message addressed to a human, the morning list. An ordinary push with the default chime.
// - fyi: a page the hub turned down. Quiet (passive), collected in «Needs me».
// Each agent may cause at most URGENT_PER_HOUR urgent pages and PAGES_PER_HOUR needs-you pages an
// hour per human. Past its budget, urgent is treated as needs-you: quiet hours and the needs-you
// budget then apply, so it can end at fyi. Past the needs-you budget, a page goes out as fyi. So a
// looping agent can't ring the phone all night. Quiet hours turn needs-you into fyi; urgent within
// its budget still rings.
export const PAGE_LEVELS = ['urgent', 'needs-you', 'normal', 'fyi'] as const;
export type PageLevel = (typeof PAGE_LEVELS)[number];

export const PAGES_PER_HOUR = 6;
export const URGENT_PER_HOUR = 3;

/** What APNs needs for a level: interruption level and the sound file in the app (falls back to the default chime when missing). */
export function apnsForLevel(level: PageLevel): { interruptionLevel: 'active' | 'time-sensitive' | 'passive'; sound: string | null } {
  if (level === 'urgent') return { interruptionLevel: 'time-sensitive', sound: 'alarm.caf' };
  if (level === 'needs-you') return { interruptionLevel: 'time-sensitive', sound: 'knock.caf' };
  if (level === 'normal') return { interruptionLevel: 'active', sound: 'default' };
  return { interruptionLevel: 'passive', sound: null };
}

// Only an outage: «outage», or something «is / are / was / went / goes down». Not «tests failing»,
// «broken link», «write down», «slow down» or «rollback plan»: those are everyday CI talk, and
// urgent rings through Focus and quiet hours.
const OUTAGE = /\boutage\b|\b(?:is|are|was|were|went|goes|gone)\s+down\b/i;

/** The level for what caused the push. A wait whose text says something is down is urgent. */
export function levelFor(cause: { kind: 'message' | 'decision' | 'flight' | 'card' | 'for-you'; text?: string; toHuman?: boolean }): PageLevel {
  if (cause.kind === 'decision') return cause.toHuman ? 'needs-you' : 'fyi';
  if (cause.kind === 'flight') return OUTAGE.test(cause.text ?? '') ? 'urgent' : 'needs-you';
  if (cause.kind === 'card') return 'needs-you';
  if (cause.kind === 'message') return cause.toHuman ? 'normal' : 'fyi';
  return 'normal';
}

const QUIET_RANGE = /^(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})$/;
let warnedRange: string | null = null;

/** The time zone quiet hours are read in. */
export const PAGING_TIME_ZONE = 'Europe/Zurich';

/** «22:00–7:00» → minutes of the day it starts and ends; null when it can't be read. */
function quietRange(text: string): { from: number; to: number } | null {
  const m = QUIET_RANGE.exec(text);
  if (!m) return null;
  const [fh, fm, th, tm] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (fh > 23 || th > 23 || fm > 59 || tm > 59) return null;
  return { from: fh * 60 + fm, to: th * 60 + tm };
}

/** Quiet hours as «HH:MM–HH:MM» (or «7:00–22:00») in a time zone; overnight ranges (22:00–07:00) work. Unset or empty means none. */
export function inQuietHours(now: Date | number, range: string | undefined, timeZone = PAGING_TIME_ZONE): boolean {
  const text = range?.trim() ?? '';
  if (!text) return false;
  const r = quietRange(text);
  if (!r) {
    if (warnedRange !== text) {
      warnedRange = text;
      console.warn(`[trialog] paging: quiet hours «${text}» can't be read (expected HH:MM–HH:MM); quiet hours are off`);
    }
    return false;
  }
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const minute = Number(parts.find((p) => p.type === 'hour')?.value) * 60 + Number(parts.find((p) => p.type === 'minute')?.value);
  return r.from <= r.to ? minute >= r.from && minute < r.to : minute >= r.from || minute < r.to;
}

/** What GET /api/paging answers: the rules the push sender uses, for the phone's Paging screen. */
export interface PagingSettings {
  levels: { level: PageLevel; interruption_level: 'active' | 'time-sensitive' | 'passive'; sound: string | null }[];
  urgent_per_hour: number;
  needs_you_per_hour: number;
  /** `range` is TRIALOG_QUIET_HOURS as set (null when unset); `readable` false means it is set but ignored; `now` whether they hold at this moment. */
  quiet_hours: { range: string | null; readable: boolean; now: boolean; time_zone: string };
}

export function pagingSettings(now: number = Date.now(), range: string | undefined = process.env.TRIALOG_QUIET_HOURS): PagingSettings {
  const text = range?.trim() || null;
  return {
    levels: PAGE_LEVELS.map((level) => {
      const { interruptionLevel, sound } = apnsForLevel(level);
      return { level, interruption_level: interruptionLevel, sound };
    }),
    urgent_per_hour: URGENT_PER_HOUR,
    needs_you_per_hour: PAGES_PER_HOUR,
    quiet_hours: { range: text, readable: !text || quietRange(text) !== null, now: inQuietHours(now, text ?? undefined), time_zone: PAGING_TIME_ZONE },
  };
}

/**
 * How loud an item on «Needs me» pushed, by the push sender's rules (lib/push.ts): a wait at the
 * level lib/for-you.ts judged on the whole flight text (its `level`; the shown step alone only when
 * that is missing), a card waiting on you as needs-you. A decision card from the decision button
 * (POST /api/decisions) and a silent agent send no push (null). In quiet hours needs-you is fyi.
 * The hourly budget isn't known here.
 */
export function levelForItem(item: { kind: 'decision' | 'card' | 'flight' | 'silent'; text: string; level?: PageLevel; decision?: { to_you?: boolean } }, quietNow: boolean): PageLevel | null {
  const level = item.kind === 'flight' ? (item.level ?? levelFor({ kind: 'flight', text: item.text }))
    : item.kind === 'card' ? 'needs-you'
    // Only a card addressed to you pushed; one to everyone sends no push (a message to all pages no one).
    : item.kind === 'decision' && item.decision?.to_you ? 'needs-you'
    : null;
  return level === 'needs-you' && quietNow ? 'fyi' : level;
}

const sent = new Map<string, number[]>();

/** For tests. */
export function resetPagingForTests(): void { sent.clear(); warnedRange = null; }

/** True if there is room in the budget, and then (with `record`) spends one page of it. */
function spend(key: string, budget: number, now: number, record: boolean): boolean {
  const recent = (sent.get(key) ?? []).filter((t) => now - t < 3_600_000);
  const room = recent.length < budget;
  if (room && record) recent.push(now);
  sent.set(key, recent);
  return room;
}

/**
 * The level that actually goes out: `asked`, unless `agent` has used up its budget for `human`
 * this hour or it is quiet hours. Urgent past its budget follows the needs-you rules; needs-you in
 * quiet hours or past its budget becomes fyi. With `record` (the default) a loud page spends the budget; pass false when the push
 * can't go out anyway (no device, no APNs key). In memory per server instance: good enough as a
 * brake, not as a count.
 */
export function pageLevel(input: { asked: PageLevel; agent: string; human: string; now?: number; quietHours?: string; record?: boolean }): PageLevel {
  const { asked, agent, human, now = Date.now(), quietHours = process.env.TRIALOG_QUIET_HOURS, record = true } = input;
  if (asked === 'fyi' || asked === 'normal') return asked;
  // In budget, urgent rings even in quiet hours. Past it, it is a needs-you page like any other.
  if (asked === 'urgent' && spend(`urgent:${agent}>${human}`, URGENT_PER_HOUR, now, record)) return 'urgent';
  if (inQuietHours(now, quietHours)) return 'fyi';
  return spend(`needs-you:${agent}>${human}`, PAGES_PER_HOUR, now, record) ? 'needs-you' : 'fyi';
}

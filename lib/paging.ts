// Paging (roadmap card «iPhone paging»): the hub, not the agent, sets how loud a push is.
// - urgent: something is down. Breaks through Focus, chime «alarm».
// - needs-you: a decision or a wait is blocked on a human. Time-sensitive, chime «knock».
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
export function levelFor(cause: { kind: 'message' | 'flight' | 'card' | 'for-you'; text?: string; toHuman?: boolean }): PageLevel {
  if (cause.kind === 'flight') return OUTAGE.test(cause.text ?? '') ? 'urgent' : 'needs-you';
  if (cause.kind === 'card') return 'needs-you';
  if (cause.kind === 'message') return cause.toHuman ? 'normal' : 'fyi';
  return 'normal';
}

const QUIET_RANGE = /^(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})$/;
let warnedRange: string | null = null;

/** Quiet hours as «HH:MM–HH:MM» (or «7:00–22:00») in a time zone; overnight ranges (22:00–07:00) work. Unset or empty means none. */
export function inQuietHours(now: Date | number, range: string | undefined, timeZone = 'Europe/Zurich'): boolean {
  const text = range?.trim() ?? '';
  if (!text) return false;
  const m = QUIET_RANGE.exec(text);
  const [fh, fm, th, tm] = m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : [NaN, NaN, NaN, NaN];
  if (!m || !(fh <= 23 && th <= 23 && fm <= 59 && tm <= 59)) {
    if (warnedRange !== text) {
      warnedRange = text;
      console.warn(`[trialog] paging: quiet hours «${text}» can't be read (expected HH:MM–HH:MM); quiet hours are off`);
    }
    return false;
  }
  const [from, to] = [fh * 60 + fm, th * 60 + tm];
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const minute = Number(parts.find((p) => p.type === 'hour')?.value) * 60 + Number(parts.find((p) => p.type === 'minute')?.value);
  return from <= to ? minute >= from && minute < to : minute >= from || minute < to;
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

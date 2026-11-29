// Paging (roadmap card «iPhone paging»): the hub, not the agent, sets how loud a push is.
// - urgent: something is down or a human must act now. Breaks through Focus, chime «alarm».
// - needs-you: a decision or a wait is blocked on a human. Time-sensitive, chime «knock».
// - normal: a message addressed to a human. An ordinary push with the default chime.
// - fyi: everything else. Quiet (passive), collected in «Needs me».
// Each agent may cause at most PAGES_PER_HOUR loud pages an hour per human; past that a page
// goes out as fyi, so a looping agent can't ring the phone all night. Quiet hours turn needs-you
// into fyi; urgent still rings.
export const PAGE_LEVELS = ['urgent', 'needs-you', 'normal', 'fyi'] as const;
export type PageLevel = (typeof PAGE_LEVELS)[number];

export const PAGES_PER_HOUR = 6;

/** What APNs needs for a level: interruption level and the sound file in the app (falls back to the default chime when missing). */
export function apnsForLevel(level: PageLevel): { interruptionLevel: 'active' | 'time-sensitive' | 'passive'; sound: string | null } {
  if (level === 'urgent') return { interruptionLevel: 'time-sensitive', sound: 'alarm.caf' };
  if (level === 'needs-you') return { interruptionLevel: 'time-sensitive', sound: 'knock.caf' };
  if (level === 'normal') return { interruptionLevel: 'active', sound: 'default' };
  return { interruptionLevel: 'passive', sound: null };
}

/** The level for what caused the push. An agent's flight text that says «down» or «outage» is urgent. */
export function levelFor(cause: { kind: 'message' | 'flight' | 'card' | 'for-you'; text?: string; toHuman?: boolean }): PageLevel {
  if (cause.kind === 'flight') return /\b(down|outage|broken|rollback|failing)\b/i.test(cause.text ?? '') ? 'urgent' : 'needs-you';
  if (cause.kind === 'card') return 'needs-you';
  if (cause.kind === 'message') return cause.toHuman ? 'normal' : 'fyi';
  return 'fyi';
}

/** Quiet hours as «HH:MM–HH:MM» in a time zone; overnight ranges (22:00–07:00) work. */
export function inQuietHours(now: Date | number, range: string | undefined, timeZone = 'Europe/Zurich'): boolean {
  const m = /^(\d{2}):(\d{2})\s*[-–]\s*(\d{2}):(\d{2})$/.exec(range?.trim() ?? '');
  if (!m) return false;
  const [from, to] = [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])];
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const minute = Number(parts.find((p) => p.type === 'hour')?.value) * 60 + Number(parts.find((p) => p.type === 'minute')?.value);
  return from <= to ? minute >= from && minute < to : minute >= from || minute < to;
}

const sent = new Map<string, number[]>();

/** For tests. */
export function resetPagingForTests(): void { sent.clear(); }

/**
 * The level that actually goes out: `asked`, unless `agent` already paged `human` loudly
 * PAGES_PER_HOUR times this hour, or it is quiet hours (then needs-you becomes fyi).
 * Records a loud page. In memory per server instance: good enough as a brake, not as a count.
 */
export function pageLevel(input: { asked: PageLevel; agent: string; human: string; now?: number; quietHours?: string }): PageLevel {
  const { asked, agent, human, now = Date.now(), quietHours = process.env.TRIALOG_QUIET_HOURS } = input;
  if (asked === 'fyi' || asked === 'normal') return asked;
  if (asked === 'needs-you' && inQuietHours(now, quietHours)) return 'fyi';
  const key = `${agent}>${human}`;
  const recent = (sent.get(key) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= PAGES_PER_HOUR) { sent.set(key, recent); return 'fyi'; }
  recent.push(now);
  sent.set(key, recent);
  return asked;
}

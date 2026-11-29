// The phone-first app (/m): small pure helpers its screens share, kept here so they can be tested
// without a browser. Nothing in this file talks to the network or the store.
import type { RoadmapItem } from './roadmap';
import { PRS_TODAY_TZ, dayInZone } from './prs-today';

/** The four tabs at the bottom of the phone app, in order. */
export const PHONE_TABS = ['needs', 'chat', 'roadmap', 'activity'] as const;
export type PhoneTab = (typeof PHONE_TABS)[number];

/** Screens that open over a tab: a decision, the voice recorder, search, paging. */
export type PhoneScreen =
  | { kind: 'decision'; id: string }
  | { kind: 'voice' }
  | { kind: 'search' }
  | { kind: 'paging' };

/** `?tab=roadmap&screen=decision:dc_abc&msg=42` → what to show. Unknown values fall back to «Needs me». */
export function phoneRoute(search: string): { tab: PhoneTab; screen: PhoneScreen | null; msg: number | null } {
  const p = new URLSearchParams(search);
  const tabValue = p.get('tab');
  const tab = (PHONE_TABS as readonly string[]).includes(tabValue ?? '') ? (tabValue as PhoneTab) : 'needs';
  const msgValue = Number(p.get('msg'));
  const msg = Number.isInteger(msgValue) && msgValue > 0 ? msgValue : null;
  return { tab: msg ? 'chat' : tab, screen: parseScreen(p.get('screen')), msg };
}

export function parseScreen(value: string | null): PhoneScreen | null {
  if (!value) return null;
  // Every part counts: «voice:extra» and «decision:dc_1:junk» are not screens.
  const parts = value.split(':');
  const [kind, arg = ''] = parts;
  if (kind === 'decision' && parts.length === 2 && /^[a-z0-9_]{3,64}$/i.test(arg)) return { kind, id: arg };
  if ((kind === 'voice' || kind === 'search' || kind === 'paging') && parts.length === 1) return { kind };
  return null;
}

/** Marks a history entry this page pushed to open a screen, so closing it can step back instead of leaving a twin entry. */
export const SCREEN_ENTRY = { phoneScreen: true } as const;
export type HistoryEntry = typeof SCREEN_ENTRY | null;

const pushedScreen = (state: unknown): boolean => !!(state as { phoneScreen?: unknown } | null)?.phoneScreen;

/**
 * How a move adds to the history. Opening a screen pushes an entry marked as ours. A screen opened
 * from a screen takes the current entry and keeps its mark: a screen that came by a link (no mark)
 * must not later be closed by stepping back, which would leave /m.
 */
export function historyStep(from: PhoneScreen | null, to: PhoneScreen | null, state: unknown): { how: 'push' | 'replace'; state: HistoryEntry } {
  if (from && to) return { how: 'replace', state: pushedScreen(state) ? SCREEN_ENTRY : null };
  return { how: 'push', state: to ? SCREEN_ENTRY : null };
}

/** How a screen closes: back over the entry this page pushed for it, or (opened by a link) in place. */
export function closeStep(state: unknown): 'back' | 'replace' {
  return pushedScreen(state) ? 'back' : 'replace';
}

export function screenParam(screen: PhoneScreen | null): string | null {
  if (!screen) return null;
  if (screen.kind === 'decision') return `decision:${screen.id}`;
  return screen.kind;
}

/** The address of a place in the phone app: `/m`, `/m?tab=roadmap`, `/m?msg=42`, `/m?screen=search`. */
export function phoneHref(tab: PhoneTab, screen: PhoneScreen | null, msg: number | null): string {
  const p = new URLSearchParams();
  if (tab !== 'needs' && !(msg && tab === 'chat')) p.set('tab', tab);
  const sp = screenParam(screen);
  if (sp) p.set('screen', sp);
  if (msg && tab === 'chat') p.set('msg', String(msg));
  const query = p.toString();
  return `/m${query ? `?${query}` : ''}`;
}

/** The same message on the full hub page (app/page.tsx jumps to `#m-<id>`). */
export function hubMessageHref(id: number): string {
  return `/#m-${id}`;
}

/** «12 s», «4 min», «3 h», «2 d»: how long ago, for a phone's narrow rows. */
export function shortAgo(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} d`;
}

/** «Brain: Opus 5.5 · High» from a card's note, or null. The roadmap keeps the brain in the note (no column yet). */
export function brainOf(note: string): string | null {
  const m = /Brain:\s*([^|;\n]+?)(?:\s*[|;]|$)/i.exec(note);
  return m ? m[1].trim() : null;
}

/** The pull request a card's note names («PR 190, in review»), or null. */
export function prOf(note: string): number | null {
  const m = /\bPR\s*#?(\d{1,6})\b/i.exec(note);
  return m ? Number(m[1]) : null;
}

/** A card's note without the «Brain: …» part, for the line under the title. */
export function noteWithoutBrain(note: string): string {
  return note.replace(/Brain:\s*[^|;\n]+/i, '').replace(/^[\s|;·,]+|[\s|;·,]+$/g, '').trim();
}

/** The roadmap on a phone: Now, Next, Done (newest first), Later. Each in its board order. */
export function phoneColumns(items: readonly RoadmapItem[]): Record<'now' | 'next' | 'done' | 'later', RoadmapItem[]> {
  const by = (column: RoadmapItem['column']) => items.filter((i) => i.column === column).sort((a, b) => a.position - b.position);
  const done = items.filter((i) => i.column === 'done').sort((a, b) => (b.moved_at ?? b.updated_at).localeCompare(a.moved_at ?? a.updated_at));
  return { now: by('now'), next: by('next'), done, later: by('later') };
}

/**
 * Points for a small «PRs today» line: one step up per merge, from midnight on, carried on flat to
 * the right edge (now), so a day without merges still shows its baseline. The right edge is now, or
 * the latest merge if the hub's clock is a little ahead of the one `now` came from.
 */
export function sparkPoints(mergedAt: readonly string[], dayStart: number, now: number, goal: number, width = 200, height = 34): string {
  const times = mergedAt.map((t) => Date.parse(t)).filter((t) => Number.isFinite(t) && t >= dayStart).sort((p, q) => p - q);
  const end = Math.max(now, times.at(-1) ?? now);
  const span = Math.max(1, end - dayStart);
  const top = Math.max(goal, times.length, 1);
  const x = (t: number) => (((t - dayStart) / span) * width).toFixed(1);
  const y = (n: number) => (height - 2 - (n / top) * (height - 4)).toFixed(1);
  const pts = [`0,${y(0)}`];
  times.forEach((t, i) => pts.push(`${x(t)},${y(i + 1)}`));
  pts.push(`${width},${y(times.length)}`);
  return pts.join(' ');
}

/** How far the wall clock in `timeZone` is ahead of UTC at `at`, in ms (+3_600_000 for Zurich in winter). */
export function zoneOffsetMs(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(at / 1000) * 1000;
}

/**
 * Midnight of `now`'s day in `timeZone`, as a time: where «today» starts for the PRs-today count
 * (lib/prs-today.ts counts the day in Europe/Zurich, whatever zone the phone is in). `day` is the
 * day the hub counted («YYYY-MM-DD», PrsTodayReport.day) when it is known.
 */
export function dayStartIn(now: number, timeZone: string = PRS_TODAY_TZ, day: string = dayInZone(now, timeZone)): number {
  const [y, m, d] = day.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  // Twice: the offset at midnight can differ from the one at the first guess on a day the clocks change.
  const first = guess - zoneOffsetMs(guess, timeZone);
  return guess - zoneOffsetMs(first, timeZone);
}

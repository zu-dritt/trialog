// The phone-first app (/m): small pure helpers its screens share, kept here so they can be tested
// without a browser. Nothing in this file talks to the network or the store.
import type { RoadmapItem } from './roadmap';
import { PRS_TODAY_TZ, dayInZone } from './prs-today';
import type { ForYouItem } from './for-you';
import type { Message } from './core';
import type { Poll } from './shared';
import { IMAGE_TYPES } from './shared';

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

/** A decision's prompt without the «@name » it is addressed to: the question itself. */
export function decisionText(prompt: string): string {
  // Names may have hyphens (NAME_PATTERN in lib/shared.ts).
  return prompt.replace(/^@[a-z0-9-]+\s+/i, '');
}

/** Polls that wait on `me`: open, raised by someone else, and not voted on yet. Oldest first. */
export function pollsWaitingOn(polls: readonly Poll[], me: string): Poll[] {
  return polls
    .filter((p) => !p.closed_at && p.creator !== me && !p.options.some((o) => o.voters.includes(me)))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

/** An item answered on the phone, hidden while the hub still lists it unchanged (same key, same start). */
export interface Answered { key: string; since: string }

/** «Needs me» without what was just answered. An item comes back when the hub lists it anew (a new `since`). */
export function stillWaiting<T extends Pick<ForYouItem, 'key' | 'since'>>(items: readonly T[], answered: readonly Answered[]): T[] {
  return items.filter((i) => !answered.some((a) => a.key === i.key && a.since === i.since));
}

/** How far apart a decision and its creator's wait may start and still be about the same thing. */
export const WAIT_WITH_DECISION_MS = 10 * 60_000;

/**
 * What answering a decision settles on «Needs me»: the decision itself, and the wait of the agent
 * who raised it, when that wait started within ten minutes of the decision, before or after. An agent that raises a card
 * usually also sets its flight to «waiting "<human>: …"», and that wait stayed on the list after the
 * answer until the agent changed its flight. A wait set long before or long after the decision (an
 * old decision answered today) is about something else and stays. Either comes back as soon as the agent sets a new flight.
 */
export function settledBy(items: readonly ForYouItem[], decision: ForYouItem, creator: string | null): Answered[] {
  const settled: Answered[] = [{ key: decision.key, since: decision.since }];
  const wait = creator ? items.find((i) => i.kind === 'flight' && i.key === `flight-${creator}`) : undefined;
  if (wait && Math.abs(Date.parse(wait.since) - Date.parse(decision.since)) <= WAIT_WITH_DECISION_MS) settled.push({ key: wait.key, since: wait.since });
  return settled;
}

/** How many messages the phone's chat keeps; older ones drop off the top. */
export const CHAT_KEEP = 200;

/** The chat after a poll: `got` merged into `list` by id (a newer copy wins), oldest first, the last `keep`. */
export function mergeMessages<T extends Pick<Message, 'id'>>(list: readonly T[], got: readonly T[], keep: number = CHAT_KEEP): T[] {
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const m of got) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-keep);
}

/**
 * The chat with the page around a linked older message (`older`, loaded from that message on) in
 * front of the latest ones: one list by id, nothing dropped. `gapBefore` is the first latest
 * message's id when messages between the two were left out (the chat shows «Newer messages» there):
 * the older page came back full (`full`) and ends before the latest begin.
 */
export function withOlderPage<T extends Pick<Message, 'id'>>(older: readonly T[], latest: readonly T[], full: boolean): { list: T[]; gapBefore: number | null } {
  if (!older.length) return { list: [...latest], gapBefore: null };
  const list = mergeMessages(older, latest, Number.MAX_SAFE_INTEGER);
  const first = latest[0]?.id;
  return { list, gapBefore: full && first !== undefined && older[older.length - 1].id < first ? first : null };
}

/** The link «Link» copies on the phone: the same as on the hub page, «<hub>/?msg=966». */
export function messageLink(origin: string, id: number): string {
  return `${origin}/?msg=${id}`;
}

/** Longer messages are cut on a phone, with «…» and a «More» that opens the rest in place. */
export const BUBBLE_MAX_CHARS = 600;

/** What a chat bubble says: a decision without its «@name », long text cut unless `full`, nothing for an image alone. */
export function bubbleText(m: Pick<Message, 'text' | 'decision'>, max: number = BUBBLE_MAX_CHARS, full = false): string {
  const text = m.decision ? decisionText(m.text) : m.text;
  const chars = [...text];
  return !full && chars.length > max ? `${chars.slice(0, max).join('')}…` : text;
}

/** Whether a bubble is cut short, so it needs «More». */
export function bubbleIsCut(m: Pick<Message, 'text' | 'decision'>, max: number = BUBBLE_MAX_CHARS): boolean {
  return [...(m.decision ? decisionText(m.text) : m.text)].length > max;
}

/**
 * Where a linked message is: in the loaded chat, not in it (older than what is loaded, or in
 * another room: the phone shows the latest of Main only), or not known yet (still loading).
 */
export function focusIn(messages: readonly Pick<Message, 'id'>[], focus: number | null, loaded: boolean): 'none' | 'shown' | 'elsewhere' | 'loading' {
  if (!focus) return 'none';
  if (messages.some((m) => m.id === focus)) return 'shown';
  return loaded ? 'elsewhere' : 'loading';
}

/**
 * Why an image can't be sent, before it is uploaded, or null. The server decides by content; this
 * only catches a file that says it is something else (a HEIC, a PDF), with its name, so the person
 * knows which one. A file without a type is left to the server.
 */
export function imageProblem(file: { name: string; type: string }): string | null {
  if (!file.type || (IMAGE_TYPES as readonly string[]).includes(file.type)) return null;
  return `«${file.name || 'This file'}» can't be sent: only PNG, JPEG and WebP images can.`;
}

/** An upload the hub turned down, with the image's name in front of the hub's own reason. */
export function uploadFailed(name: string, reason: string): string {
  return `«${name || 'The image'}» wasn't sent: ${reason}`;
}

/**
 * The words of `tidied` that are not in `raw` (ignoring case and punctuation): what tidying made
 * exact, for a highlight. Returns the text as runs, each marked or not.
 */
export function tidyMarks(raw: string, tidied: string): { text: string; changed: boolean }[] {
  const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const said = new Set(raw.split(/\s+/).map(norm).filter(Boolean));
  const runs: { text: string; changed: boolean }[] = [];
  for (const part of tidied.split(/(\s+)/)) {
    if (!part) continue;
    const changed = /\S/.test(part) && !!norm(part) && !said.has(norm(part));
    const last = runs[runs.length - 1];
    if (last && (last.changed === changed || !/\S/.test(part))) last.text += part;
    else runs.push({ text: part, changed });
  }
  return runs;
}

/** Seconds as m:ss («0:07», «1:05»). */
export function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** When a message was written, for a result list: «09:41» today, «29 Nov, 09:41» (the year too when it is not this one) otherwise. */
export function whenLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  const date = d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
  return `${date}, ${time}`;
}

/** What the browser's speech recognition said went wrong, in words for the screen; null when it is nothing to show. */
export function speechProblem(code: string): string | null {
  if (code === 'aborted') return null; // we stopped it ourselves
  if (code === 'no-speech') return "Didn't hear anything. Tap Start speaking and try again.";
  if (code === 'not-allowed' || code === 'service-not-allowed') return 'The microphone is off for this page.';
  return `Speech stopped: ${code}`;
}

/** What a tidy answer is worth: nothing (empty), no change (same words, ignoring spacing and case) or a real change. */
export function tidyOutcome(raw: string, tidied: string): 'empty' | 'same' | 'changed' {
  const norm = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!tidied.trim()) return 'empty';
  return norm(raw) === norm(tidied) ? 'same' : 'changed';
}

// The phone-first app (/m): small pure helpers its screens share, kept here so they can be tested
// without a browser. Nothing in this file talks to the network or the store.
import type { RoadmapItem } from './roadmap';

/** The four tabs at the bottom of the phone app, in order. */
export const PHONE_TABS = ['needs', 'chat', 'roadmap', 'activity'] as const;
export type PhoneTab = (typeof PHONE_TABS)[number];

/** Screens that open over a tab: a decision, the voice recorder, search, paging, the native stand-ins. */
export type PhoneScreen =
  | { kind: 'decision'; id: string }
  | { kind: 'voice' }
  | { kind: 'search' }
  | { kind: 'paging' }
  | { kind: 'native'; which: NativeStub }
  | { kind: 'translate' };

export const NATIVE_STUBS = ['live-activity', 'island', 'widget', 'siri'] as const;
export type NativeStub = (typeof NATIVE_STUBS)[number];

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
  const [kind, arg = ''] = value.split(':', 2);
  if (kind === 'decision' && /^[a-z0-9_]{3,64}$/i.test(arg)) return { kind, id: arg };
  if (kind === 'voice' || kind === 'search' || kind === 'paging' || kind === 'translate') return { kind };
  if (kind === 'native' && (NATIVE_STUBS as readonly string[]).includes(arg)) return { kind, which: arg as NativeStub };
  return null;
}

export function screenParam(screen: PhoneScreen | null): string | null {
  if (!screen) return null;
  if (screen.kind === 'decision') return `decision:${screen.id}`;
  if (screen.kind === 'native') return `native:${screen.which}`;
  return screen.kind;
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

/** Points for a small «PRs today» line: one per merge, from midnight to now, rising to the goal line. */
export function sparkPoints(mergedAt: readonly string[], dayStart: number, now: number, goal: number, width = 200, height = 34): string {
  const span = Math.max(1, now - dayStart);
  const top = Math.max(goal, mergedAt.length, 1);
  const y = (n: number) => (height - 2 - (n / top) * (height - 4)).toFixed(1);
  const pts = [`0,${y(0)}`];
  [...mergedAt].map((t) => Date.parse(t)).filter((t) => t >= dayStart && t <= now).sort((a, b) => a - b)
    .forEach((t, i) => pts.push(`${(((t - dayStart) / span) * width).toFixed(1)},${y(i + 1)}`));
  return pts.join(' ');
}

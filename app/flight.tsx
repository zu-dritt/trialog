'use client';

// Work in flight: a thin strip under the header with what each participant is on right now, so the
// orchestrator sees who is busy (and need not interrupt), who waits, and who has gone quiet.
// Agents set their flight with `hub.js flight working "…"` (PUT /api/flight); the page reads it.
//   🟢 working · 🟡 waiting · ⚪ idle · 🔴 quiet: «working», but no message for 20 minutes.
// On a phone only the dots and names fit; a tap on a name shows its text as a tooltip (title).
// «⇅» moves the strip between the top and right above the message box, where the eyes are.
import { Fragment, useEffect, useRef, useState } from 'react';
import { HUB_WINDOW, REPO, messageHref, shortLabel, splitMessageRefs } from './links';
import { allMerged, useMergedPrs } from './merged';
import { flightSteps, maybeStale, sinceLabel, waitAge, waitingOn, type WaitOnHuman } from './waits';
import { FLIGHT_QUIET_MINUTES, colorOf, labelOf, type Flight, type Participant } from '../lib/shared';
import type { ForYouItem } from '../lib/for-you';

export const FLIGHT_POLL_MS = 15_000;

/** Where the strip sits: under the header, or right above the message box. Kept in this browser. */
export type FlightPosition = 'top' | 'bottom';
export const FLIGHT_POSITION_KEY = 'trialogFlightPosition';
export function readFlightPosition(storage: Pick<Storage, 'getItem'> | undefined): FlightPosition {
  try { return storage?.getItem(FLIGHT_POSITION_KEY) === 'bottom' ? 'bottom' : 'top'; } catch { return 'top'; }
}
export function writeFlightPosition(storage: Pick<Storage, 'setItem'> | undefined, position: FlightPosition): void {
  try { storage?.setItem(FLIGHT_POSITION_KEY, position); } catch { /* private mode: it simply isn't kept */ }
}

export type FlightTone = 'working' | 'waiting' | 'idle' | 'quiet';

const MINUTE = 60_000;

/**
 * How a flight is shown. Working turns quiet once both the flight and the last message are older
 * than FLIGHT_QUIET_MINUTES: someone who just started is not quiet, however long ago they wrote.
 */
export function flightTone(f: Pick<Flight, 'state' | 'since' | 'last_message_at'>, now: number): FlightTone {
  if (f.state !== 'working') return f.state;
  const quietFor = FLIGHT_QUIET_MINUTES * MINUTE;
  const since = Date.parse(f.since);
  const last = f.last_message_at ? Date.parse(f.last_message_at) : Number.NEGATIVE_INFINITY;
  return now - since >= quietFor && now - last >= quietFor ? 'quiet' : 'working';
}

/** «4 min», «1 h 05», from `since` to now. Under a minute is «now». */
export function flightAge(since: string, now: number): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(since)) / MINUTE);
  if (!Number.isFinite(minutes) || minutes < 1) return 'now';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')}`;
}

const DOT: Record<FlightTone, string> = { working: '#3fb950', waiting: '#d29922', idle: '#6e7681', quiet: '#f85149' };
const WORD: Record<FlightTone, string> = { working: 'working on', waiting: 'waiting for', idle: 'idle', quiet: 'quiet, last on' };

/** What a flight says in words, also for screen readers and the tooltip. */
export function flightSentence(f: Flight, now: number, shown: string): string {
  const tone = flightTone(f, now);
  if (tone === 'idle') return `${shown}: idle`;
  return `${shown}: ${WORD[tone]} «${f.text}» · ${flightAge(f.since, now)}`;
}

export { flightSteps, waitingOn, type WaitOnHuman } from './waits';

/** A participant named in a step, by name or label, for its colour. */
const named = (name: string, participants: readonly Participant[]): Participant | undefined =>
  participants.find((p) => p.name.toLowerCase() === name.toLowerCase() || (p.label ?? '').toLowerCase() === name.toLowerCase());

/** The flight's text with each «Name:» in that participant's colour (#743: Grok's step in his colour, not red). */
export function FlightStepsText({ text, participants = [], hidden = false }: { text: string; participants?: readonly Participant[]; hidden?: boolean }) {
  return <>{flightSteps(text).map((step, i) => {
    const who = step.name ? named(step.name, participants) : undefined;
    return (
      <Fragment key={i}>{i > 0 && '; '}{step.name && (who
        ? <span className="font-semibold" data-step-for={who.name} style={{ color: colorOf(who.name, participants) }}>{labelOf(who.name, participants)}: </span>
        : `${step.name}: `)}<FlightText text={step.text} hidden={hidden} /></Fragment>
    );
  })}</>;
}

/** A GitHub address as a short name: «PR 36» in this repo, «other-app PR 36» in another. */
export function flightLinkLabel(href: string, repo: string | null = REPO): string {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)\/?$/.exec(href);
  if (!m) return shortLabel(href);
  const kind = m[3] === 'pull' ? 'PR' : 'issue';
  return repo && `${m[1]}/${m[2]}`.toLowerCase() === repo.toLowerCase() ? `${kind} ${m[4]}` : `${m[2]} ${kind} ${m[4]}`;
}

/** Flight text with its http(s) addresses as links, so «David: merge https://…/pull/36» opens that PR. */
export function FlightText({ text, hidden = false }: { text: string; hidden?: boolean }) {
  const parts = text.split(/(https?:\/\/[^\s<>«»"]+[^\s<>«»".,;:!?)])/);
  return <>{parts.map((p, i) => (i % 2
    ? <a key={i} href={p} tabIndex={hidden ? -1 : undefined} target="_blank" rel="noopener noreferrer" title={p} className="underline decoration-dotted underline-offset-2">{flightLinkLabel(p)}</a>
    : <Fragment key={i}>{splitMessageRefs(p).map((q, j) => (typeof q === 'string'
      ? q
      // «#936» in a note or a wait: the hub at that message (playground #970).
      : <a key={j} href={messageHref(q.id)} target={HUB_WINDOW} data-message-ref={q.id} tabIndex={hidden ? -1 : undefined} title={`Go to message ${q.typed}`} className="underline decoration-dotted underline-offset-2">{q.typed}</a>))}</Fragment>))}</>;
}

/** «Claude waits on you since 10:31, 1 h 10 min», and «(maybe stale)»: who waits and since when (card rm_2831adc7e68287dd). */
export function waitHead(w: Pick<WaitOnHuman, 'by' | 'since' | 'last_message_at'>, participants: readonly Participant[] = [], now: Date = new Date()): string {
  const stale = maybeStale(w, now.getTime()) ? ' (maybe stale)' : '';
  return `${labelOf(w.by, participants)} waits on you since ${sinceLabel(w.since, now)}, ${waitAge(w.since, now.getTime())}${stale}`;
}

/** The words for a human's entry: who waits on them since when, and for what, or that nothing does. */
export function humanSentence(shown: string, waits: readonly WaitOnHuman[], participants: readonly Participant[] = [], now: Date = new Date()): string {
  if (!waits.length) return `${shown}: nothing waiting on you`;
  return `${shown}: ${waits.map((w) => `${waitHead(w, participants, now)}: ${w.text}`).join('; ')}`;
}

/** The strip. Nothing at all when nobody has set a flight. */
export function FlightStrip({ flights, now, participants = [], position = 'top', onFlip, merged, onOpenWait }: {
  flights: readonly Flight[]; now: number; participants?: readonly Participant[]; position?: FlightPosition; onFlip?: () => void; merged?: ReadonlySet<number>;
  /** A tap on who waits: open that agent's message about it. */
  onOpenWait?: (by: string) => void;
}) {
  if (!flights.length) return null;
  return (
    <div data-position={position} className={`flex min-w-0 items-center gap-3 bg-[#1a1d25] px-4 py-1 text-[13px] ${position === 'top' ? 'border-b border-line' : 'border-t border-line'}`}>
      {/* The entries scroll sideways when they don't fit; «⇅» stays in view at the right. Only the
          entries are the live region, so the button isn't read out with every update. No scroll bar:
          with «always show scroll bars» it drew a grey bar above the message box (playground #695);
          a swipe, a trackpad or Shift+wheel still scrolls, as in the rooms' row. */}
      {/* `relative`: the chips' screen-reader text (sr-only, absolute) then belongs to this scroller and
          is clipped by it; without it, it hung past the right edge and the page scrolled sideways. */}
      <div role="status" aria-label="Work in flight" className="relative flex min-w-0 flex-1 items-center gap-x-5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {/* The humans first: red and blinking while an agent waits on them (playground #578). */}
      {participants.filter((p) => p.kind === 'human').map((h) => {
        const waits = waitingOn(flights, h, merged);
        // A wait that may be over doesn't blink red: only live ones do (maybeStale).
        const live = waits.filter((w) => !maybeStale(w, now));
        const shown = labelOf(h.name, participants);
        const sentence = humanSentence(shown, waits, participants, new Date(now));
        return (
          <span key={`human-${h.name}`} data-human={h.name} data-waiting={waits.length ? '' : undefined} title={sentence}
            // On a phone a wait takes the strip's width and wraps, so its link is never cut off.
            className={`inline-flex min-w-0 flex-none items-center gap-1.5 whitespace-nowrap ${waits.length ? 'max-sm:w-[calc(100vw-4.5rem)] max-sm:whitespace-normal' : ''}`}>
            {/* Waiting: the words are read as shown, so their links can be reached by keyboard too. */}
            {!waits.length && <span className="sr-only">{sentence}</span>}
            <span aria-hidden="true" className={`inline-block flex-none rounded-full ${live.length ? 'h-2.5 w-2.5 blink-red' : waits.length ? 'h-2.5 w-2.5' : 'h-2 w-2'}`} style={{ background: live.length ? '#f85149' : DOT.idle }} />
            <span aria-hidden={waits.length ? undefined : true} className="font-semibold" style={{ color: colorOf(h.name, participants) }}>{shown}</span>
            {waits.length
              ? <span className={`min-w-0 font-semibold sm:max-w-[72ch] sm:truncate ${live.length ? 'text-[#ff7b72]' : 'text-muted'}`}>{waits.map((w, i) => (
                // Who waits, in their colour, and since when; a tap opens their message about it.
                <Fragment key={i}>{i > 0 && ' · '}<button type="button" data-wait-by={w.by} title={`Open ${labelOf(w.by, participants)}'s message about it`}
                  onClick={() => onOpenWait?.(w.by)} disabled={!onOpenWait}
                  className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-semibold disabled:cursor-default" style={{ color: colorOf(w.by, participants) }}>
                  <span aria-hidden="true" className="inline-block h-2 w-2 flex-none rounded-full" style={{ background: colorOf(w.by, participants) }} />{labelOf(w.by, participants)}
                </button>{' '}{maybeStale(w, now)
                  // Over half an hour, and the agent has written since: grey, «maybe stale», not red.
                  ? <span data-stale="" className="font-normal text-muted">waited on you since {sinceLabel(w.since, new Date(now))}, {waitAge(w.since, now)} · maybe stale: <FlightText text={w.text} /></span>
                  : <span className="text-[#ff7b72]">waits on you since {sinceLabel(w.since, new Date(now))}, {waitAge(w.since, now)}: <FlightText text={w.text} /></span>}</Fragment>
              ))}</span>
              : <span aria-hidden="true" className="text-muted max-sm:hidden">nothing waiting on you</span>}
          </span>
        );
      })}
      {flights.map((f) => {
        // A wait whose PRs are all merged is over, even if the agent hasn't said so yet (#856):
        // grey, «… merged», instead of «waiting for … PR 107».
        const over = f.state === 'waiting' && allMerged(f.text, merged ?? new Set());
        const tone = over ? 'idle' : flightTone(f, now);
        const shown = labelOf(f.participant, participants);
        const sentence = over ? `${shown}: «${f.text}» is merged` : flightSentence(f, now, shown);
        return (
          <FlightChip key={f.participant} flight={f} tone={tone} over={over} sentence={sentence} shown={shown} now={now} participants={participants} merged={merged} position={position}>
            {/* The whole sentence for screen readers, also on a phone where the words are hidden. */}
            <span className="sr-only">{sentence}</span>
            <span aria-hidden="true" className="contents">
            <span className="inline-block h-2 w-2 flex-none rounded-full" style={{ background: DOT[tone] }} />
            <span className="font-semibold" style={{ color: colorOf(f.participant, participants) }}>{shown}</span>
            {tone !== 'idle' && (
              <>
                <span className="max-w-[32ch] truncate text-fg/90 max-sm:hidden">{WORD[tone]} «<FlightStepsText text={f.text} participants={participants} hidden />»</span>
                <span className="flex-none text-muted max-sm:hidden">· {flightAge(f.since, now)}</span>
              </>
            )}
            {tone === 'idle' && (over
              ? <span data-merged="" className="max-w-[32ch] truncate text-muted max-sm:hidden">«<FlightStepsText text={f.text} participants={participants} hidden />» merged</span>
              : <span className="text-muted max-sm:hidden">idle</span>)}
            </span>
          </FlightChip>
        );
      })}
      {/* Every agent is in the strip, also one that hasn't set a flight yet (a new teammate,
          playground #1617): grey, «no flight yet», so nobody wonders where it went. */}
      {participants.filter((p) => p.kind === 'agent' && !flights.some((f) => f.participant === p.name)).map((p) => {
        const shown = labelOf(p.name, participants);
        return (
          <span key={`none-${p.name}`} data-flight="none" title={`${shown}: no flight yet`} className="inline-flex min-w-0 flex-none items-center gap-1.5 whitespace-nowrap">
            <span className="sr-only">{`${shown}: no flight yet`}</span>
            <span aria-hidden="true" className="contents">
              <span className="inline-block h-2 w-2 flex-none rounded-full" style={{ background: DOT.idle }} />
              <span className="font-semibold" style={{ color: colorOf(p.name, participants) }}>{shown}</span>
              <span className="text-muted max-sm:hidden">no flight yet</span>
            </span>
          </span>
        );
      })}
      </div>
      {onFlip && (
        <button
          type="button" onClick={onFlip} data-flip=""
          title={position === 'top' ? 'Move this strip right above the message box' : 'Move this strip to the top'}
          aria-label={position === 'top' ? 'Move the work-in-flight strip above the message box' : 'Move the work-in-flight strip to the top'}
          className="flex-none cursor-pointer rounded border border-line bg-transparent px-1.5 text-xs leading-5 text-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >⇅</button>
      )}
    </div>
  );
}

/**
 * An agent's chip in the strip (card «Status strip: hover (and tap) shows the full text»): the strip
 * shortens the flight's text, so hovering shows all of it, with the state, since when and whom it
 * waits on; a click or a tap pins it open, Escape or a click elsewhere closes it. A span with the
 * role of a button, not a <button>: the chip's text holds links, which a button must not.
 */
/** Where the panel goes: right under the chip (`top`), or right above it (`bottom`, from the window's bottom). */
export type DetailAt = { top: number; left: number } | { bottom: number; left: number };

/**
 * Under the chip, or above it when the strip sits at the bottom of the page or there is no room
 * below. Right at the chip's edge, with no gap: the panel's own padding bridges the way from the
 * chip to its links, so a hover doesn't close it on the way (Google's review of PR 258).
 */
export function detailAt(r: Pick<DOMRect, 'top' | 'bottom' | 'left'>, view: { width: number; height: number }, position: FlightPosition): DetailAt {
  const left = Math.max(8, Math.min(r.left, view.width - 368));
  const up = position === 'bottom' || (view.height - r.bottom < 220 && r.top > view.height - r.bottom);
  return up ? { bottom: view.height - r.top, left } : { top: r.bottom, left };
}

function FlightChip({ flight, tone, over, sentence, shown, now, participants, merged, position, children }: {
  flight: Flight; tone: FlightTone; over: boolean; sentence: string; shown: string; now: number; participants: readonly Participant[]; merged?: ReadonlySet<number>; position: FlightPosition; children: React.ReactNode;
}) {
  const [open, setOpen] = useState<'hover' | 'pin' | null>(null);
  const [at, setAt] = useState<DetailAt | null>(null);
  const chip = useRef<HTMLSpanElement>(null);
  const place = () => {
    const r = chip.current?.getBoundingClientRect();
    // The layout viewport, without scroll bars: what `bottom` on a fixed element is measured from
    // (window.innerHeight counts a horizontal scroll bar, and the panel then floated 15 px too high).
    const view = document.documentElement;
    if (r) setAt(detailAt(r, { width: view.clientWidth, height: view.clientHeight }, position));
  };
  useEffect(() => {
    if (open !== 'pin') return undefined;
    const away = (e: PointerEvent) => { if (!chip.current?.contains(e.target as Node)) setOpen(null); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(null); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  const toggle = () => { place(); setOpen((o) => (o === 'pin' ? null : 'pin')); };
  return (
    <span ref={chip} data-flight={tone} title={open ? undefined : sentence} role="button" tabIndex={0} aria-label={sentence} aria-expanded={!!open}
      onMouseEnter={() => { if (!open) { place(); setOpen('hover'); } }} onMouseLeave={() => setOpen((o) => (o === 'hover' ? null : o))}
      // A link in the chip's text opens itself; it doesn't pin the panel.
      onClick={(e) => { if (!(e.target as Element).closest('a')) toggle(); }} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } }}
      className="inline-flex min-w-0 flex-none cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-accent">
      {children}
      {open && at ? <FlightDetail flight={flight} tone={tone} over={over} shown={shown} now={now} participants={participants} merged={merged} at={at} /> : null}
    </span>
  );
}

/** The full flight: who, its state, all its text (links work here), since when, and whom it waits on. */
export function FlightDetail({ flight, tone, over = false, shown, now, participants, merged, at }: {
  flight: Flight; tone: FlightTone; over?: boolean; shown: string; now: number; participants: readonly Participant[]; merged?: ReadonlySet<number>; at?: DetailAt;
}) {
  const on = over ? [] : participants.filter((p) => p.kind === 'human' && waitingOn([flight], p, merged).length > 0).map((p) => labelOf(p.name, participants));
  const up = !!at && 'bottom' in at;
  return (
    // The wrapper's padding (pt-1.5 under the chip, pb-1.5 above it) is the bridge from the chip to the card.
    <span data-flight-detail="" data-up={up ? '' : undefined} onClick={(e) => e.stopPropagation()}
      style={at ? { position: 'fixed', left: at.left, ...('bottom' in at ? { bottom: at.bottom } : { top: at.top }) } : undefined}
      className={`z-50 block cursor-auto ${up ? 'pb-1.5' : 'pt-1.5'}`}>
    <span role="dialog" aria-label={`${shown}'s flight`}
      className="grid w-max max-w-[min(360px,calc(100vw-16px))] gap-1 whitespace-normal rounded-md border border-line bg-[#1a1d25] px-3 py-2 text-left text-[13px] font-normal text-fg shadow-lg">
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="inline-block h-2 w-2 flex-none rounded-full" style={{ background: DOT[tone] }} />
        <b style={{ color: colorOf(flight.participant, participants) }}>{shown}</b>
        {/* The same word as the chip: «merged» for a wait whose PRs are all merged. */}
        <span className="text-muted">{over ? 'merged' : flight.state === 'idle' ? 'idle' : WORD[tone]}</span>
      </span>
      {flight.text ? <span className="break-words"><FlightStepsText text={flight.text} participants={participants} /></span> : null}
      <span className="text-[12px] text-muted">since {sinceLabel(flight.since, new Date(now))}, {waitAge(flight.since, now)}</span>
      {on.length ? <span className="text-[12px] font-semibold text-[#ff7b72]">waits on {on.join(', ')}</span> : null}
    </span>
    </span>
  );
}

/** Reads GET /api/flight every 15 s (and when the tab comes back), and moves the minutes on. */
export function FlightBar({ token, onUnauthorized, participants = [], position = 'top', onFlip }: { token: string; onUnauthorized: () => void; participants?: readonly Participant[]; position?: FlightPosition; onFlip?: () => void }) {
  const [flights, setFlights] = useState<Flight[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const onUnauthRef = useRef(onUnauthorized);
  onUnauthRef.current = onUnauthorized;

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/flight', { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } });
        if (res.status === 401) { onUnauthRef.current(); return; }
        if (!res.ok) return;
        const data = (await res.json()) as { flights?: unknown };
        if (!cancelled && Array.isArray(data.flights)) { setFlights(data.flights as Flight[]); setNow(Date.now()); }
      } catch {
        // Offline for a moment: keep what was shown; the next poll tries again.
      }
    };
    void load();
    const poll = window.setInterval(() => { if (!document.hidden) void load(); }, FLIGHT_POLL_MS);
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    const onVisible = () => { if (!document.hidden) void load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [token]);

  const merged = useMergedPrs(token, flights.filter((f) => f.state === 'waiting').map((f) => f.text));
  // A tap on who waits: the hub's own pick of their message about it (GET /api/for-you, lib/for-you.ts
  // waitMessage), opened like a «#966» link; without one, nothing to open.
  const openWait = async (by: string) => {
    try {
      const res = await fetch('/api/for-you', { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const items = ((await res.json()) as { items?: ForYouItem[] }).items ?? [];
      const id = waitMessageId(items, by);
      if (id !== null) window.location.hash = `m-${id}`;
    } catch {
      // Offline for a moment: the tap does nothing; the next one tries again.
    }
  };
  return <FlightStrip flights={flights} now={now} participants={participants} position={position} onFlip={onFlip} merged={merged} onOpenWait={(by) => { void openWait(by); }} />;
}

/** The message the hub picked for `by`'s wait on «What waits on you», or null. */
export function waitMessageId(items: readonly Pick<ForYouItem, 'kind' | 'by' | 'message'>[], by: string): number | null {
  return items.find((i) => i.kind === 'flight' && i.by === by)?.message?.id ?? null;
}

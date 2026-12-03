'use client';

// Health chips, to the right of the Guard ring under the message box: one small chip per agent with
// a heartbeat dot, the agent's emoji and one word for what it is doing. The dot is green while the hub
// heard from the agent in the last 10 minutes (a message, its status or its flight), amber from 10, grey
// from 20: a watcher that hangs goes grey on its own, with no self-report. The chip turns red while the
// agent waits on a human. Hover, focus or a tap opens the detail: «Claude · <flight text> · last merge:
// PR 133, 09:48». The numbers come from GET /api/health (lib/health.ts); nothing is stored for them.
//
// The stop switch per seat (roadmap card rm_8fab33e9f2e4764c, lib/seat-stops.ts): a stopped seat's chip
// reads ⏸️ «stopped» for everyone, and its card says who stopped it and when. A human (the orchestrator)
// finds «Stop <seat>» in the card, with a one-tap confirmation, and «Start <seat>» on a stopped seat,
// without one. Both go through PUT /api/seats/stops; GET /api/seats/stops is read with the health.
import { useEffect, useId, useRef, useState } from 'react';
import { FlightText, flightAge } from './flight';
import { REPO, messageHref, pullRequestUrl } from './links';
import { heartbeatOf, isStuck, type AgentHealth, type Heartbeat, type HealthReport } from '../lib/health';
import type { SeatStopView } from '../lib/seat-stops';
import { colorOf, labelOf, type Participant } from '../lib/shared';

/** How often the chips ask GET /api/health (the flight strip asks every 15 s too). */
export const HEALTH_POLL_MS = 15_000;

type ApiFn = (path: string, options?: RequestInit) => Promise<Response>;

export const HEARTBEAT_COLORS: Record<Heartbeat, string> = { green: '#3fb950', amber: '#d29922', grey: '#6e7681' };
const BLOCKED_COLOR = '#f85149';
const STOPPED_COLOR = '#8b949e';

const timeFmt = new Intl.DateTimeFormat('de-CH', { hour: '2-digit', minute: '2-digit' });
const timeOf = (iso: string): string => timeFmt.format(new Date(iso));

/** An agent as shown now: the hub's age of its last word, moved on by the time since the page asked. */
export function ageNow(agent: Pick<AgentHealth, 'heard_ago_ms'>, fetchedAt: number, now: number): number | null {
  return agent.heard_ago_ms === null ? null : agent.heard_ago_ms + Math.max(0, now - fetchedAt);
}

/** «heard just now», «heard 12 min ago», «not heard today». */
export function heardText(ageMs: number | null): string {
  if (ageMs === null) return 'not heard today';
  const age = flightAge(new Date(0).toISOString(), ageMs);
  return age === 'now' ? 'heard just now' : `heard ${age} ago`;
}

/** The detail in one line, as the tooltip's first words: «Claude · building «PR 7» · last merge: PR 133, 09:48». */
export function detailLine(agent: AgentHealth, label: string, format: (iso: string) => string = timeOf): string {
  const doing = agent.state === 'idle' || !agent.text ? 'resting' : `${agent.word} «${agent.text}»`;
  const merge = agent.last_merge ? `last merge: PR ${agent.last_merge.pr}, ${format(agent.last_merge.merged_at)}` : 'no merge of its own yet';
  return [label, doing, merge].join(' · ');
}

/** «woken 10:04, nothing since»: a wake-up the agent let pass (lib/missed-wake.ts). */
export function missedWakeLine(wake: NonNullable<AgentHealth['missed_wake']>, format: (iso: string) => string = timeOf): string {
  return `woken ${format(wake.woken_at)}, nothing since`;
}

/**
 * The chip's look: heartbeat colour, emoji and word, and whether it is red. Stopped wins (the
 * orchestrator's own switch), then blocked on a human, then stuck.
 */
export function chipLook(agent: AgentHealth, ageMs: number | null, stopped = false): { heartbeat: Heartbeat; emoji: string; word: string; blocked: boolean; stuck: boolean; stopped: boolean } {
  const blocked = !stopped && agent.blocked !== null;
  const stuck = !stopped && isStuck(agent);
  const emoji = stopped ? '⏸️' : blocked ? '⛔' : stuck ? '💤' : agent.emoji;
  const word = stopped ? 'stopped' : blocked ? 'blocked' : stuck ? 'stuck' : agent.word;
  return { heartbeat: heartbeatOf(ageMs), emoji, word, blocked, stuck, stopped };
}

/** The question before a stop: «Stop Google? It gets no wake-ups and can't post until you start it again.» */
export const stopQuestion = (label: string): string => `Stop ${label}? It gets no wake-ups and can't post until you start it again.`;

/** «Stopped by Orchestrator at 10:04: no wake-ups, can't post.» */
export function stoppedLine(stop: SeatStopView, participants: readonly Participant[], format: (iso: string) => string = timeOf): string {
  return `Stopped by ${labelOf(stop.stopped_by, participants)} at ${format(stop.stopped_at)}: no wake-ups, can't post.`;
}

/** Stops (true) or starts (false) a seat: PUT /api/seats/stops. Resolves to the stop, or null after a start; throws the hub's reason. */
export async function putSeatStop(api: ApiFn, participant: string, stopped: boolean): Promise<SeatStopView | null> {
  const res = await api('/api/seats/stops', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ participant, stopped }) });
  const body = (await res.json().catch(() => ({}))) as { stop?: SeatStopView | null; error?: string };
  if (!res.ok) throw new Error(body.error || `The hub answered ${res.status}.`);
  return body.stop ?? null;
}

/** The switch in a chip's card, for a human only. Stopping asks once; starting doesn't. */
export function StopSwitch({ label, stopped, confirming, busy, error, onAsk, onConfirm, onCancel, onStart }: {
  label: string; stopped: boolean; confirming: boolean; busy: boolean; error: string;
  onAsk: () => void; onConfirm: () => void; onCancel: () => void; onStart: () => void;
}) {
  const btn = 'inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-xs font-semibold disabled:cursor-default disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
  return (
    <div data-stop-switch="" className="mt-2 border-t border-line pt-2">
      {confirming ? (
        <div role="alertdialog" aria-label={`Stop ${label}?`} data-stop-confirm="">
          <p className="m-0 font-semibold text-fg">{stopQuestion(label)}</p>
          <div className="mt-1.5 flex gap-1.5">
            <button type="button" disabled={busy} onClick={onConfirm} data-stop-action="confirm" className={`${btn} border-bad bg-[#2a1618] text-[#ff7b72]`}>{busy ? 'Stopping…' : `Stop ${label}`}</button>
            <button type="button" disabled={busy} onClick={onCancel} data-stop-action="cancel" className={`${btn} border-line bg-transparent text-muted`}>Cancel</button>
          </div>
        </div>
      ) : stopped ? (
        <button type="button" disabled={busy} onClick={onStart} data-stop-action="start" className={`${btn} border-[#2ea043] bg-[#12261a] text-[#3fb950]`}>{busy ? 'Starting…' : <><span aria-hidden="true">▶️</span>Start {label}</>}</button>
      ) : (
        <button type="button" disabled={busy} onClick={onAsk} data-stop-action="stop" className={`${btn} border-line bg-transparent text-muted hover:text-fg`}><span aria-hidden="true">⏸️</span>Stop {label}</button>
      )}
      {error && <p role="alert" className="m-0 mt-1 text-bad">{error}</p>}
    </div>
  );
}

export function HealthChip({ agent, ageMs, participants, stop = null, onSwitch }: {
  agent: AgentHealth; ageMs: number | null; participants: readonly Participant[];
  /** This seat's stop, or null while it runs. */
  stop?: SeatStopView | null;
  /** Set for a human only: stops (true) or starts (false) the seat, throwing the hub's reason. */
  onSwitch?: (stopped: boolean) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [switchError, setSwitchError] = useState('');
  const flip = async (stopped: boolean) => {
    if (!onSwitch) return;
    setBusy(true);
    setSwitchError('');
    try {
      await onSwitch(stopped);
      setConfirming(false);
    } catch (e) {
      setSwitchError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // The card is 18rem wide from the chip's left edge; a chip near the right edge opens it leftwards,
  // so it stays on screen (and never widens the page).
  const [leftwards, setLeftwards] = useState(false);
  const aim = () => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setLeftwards(r.left + 288 > window.innerWidth - 8);
  };
  const ref = useRef<HTMLSpanElement>(null);
  const tipId = useId();
  const label = labelOf(agent.participant, participants);
  const look = chipLook(agent, ageMs, stop !== null);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) { setOpen(false); setConfirming(false); } };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); setConfirming(false); } };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  const color = look.stopped ? STOPPED_COLOR : look.blocked ? BLOCKED_COLOR : colorOf(agent.participant, participants);
  return (
    <span ref={ref} onMouseEnter={aim} onFocus={aim} data-health={agent.participant} data-heartbeat={look.heartbeat} data-blocked={look.blocked ? '' : undefined} data-stuck={look.stuck ? '' : undefined} data-stopped={look.stopped ? '' : undefined} className="group relative inline-flex flex-none max-sm:static">
      <button
        type="button" onClick={() => { aim(); setOpen((v) => !v); }} aria-expanded={open} aria-describedby={tipId}
        aria-label={`${label}: ${look.word}, ${heardText(ageMs)}`}
        className={`inline-flex h-[26px] cursor-pointer items-center gap-[5px] whitespace-nowrap rounded-full border bg-[#1a1d25] px-2 text-xs leading-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${look.blocked ? 'border-bad bg-[#2a1618]' : look.stopped ? 'border-dashed border-[#6e7681]' : 'border-line'}`}
        style={{ color, ...(look.blocked || look.stopped ? {} : { borderColor: `color-mix(in srgb, ${color} 45%, #262a33)` }) }}
      >
        <span aria-hidden="true" className={`block h-[7px] w-[7px] flex-none rounded-full ${look.heartbeat === 'green' ? 'health-beat' : ''}`} style={{ background: HEARTBEAT_COLORS[look.heartbeat] }} />
        <span aria-hidden="true">{look.emoji}</span>
        <span className="font-semibold">{look.word}</span>
      </button>
      {/* The padding under the card carries the pointer from the chip to the card, so its links can be reached. */}
      <div
        id={tipId} role="tooltip" data-open={open ? '' : undefined}
        // Shut, it takes no room at all (display none, not just invisible): an invisible card still
        // counted for the page's width, and the page scrolled sideways.
        className={`absolute bottom-full z-20 hidden w-[18rem] pb-2.5 group-focus-within:block group-hover:block max-sm:left-0 max-sm:right-0 max-sm:w-auto ${leftwards ? 'right-0' : 'left-0'} ${open ? '!block' : ''}`}
      >
        <div className="rounded-[10px] border border-line bg-panel px-3 py-2.5 text-left text-xs leading-snug text-fg shadow-[0_8px_24px_rgb(0_0_0/0.5)]">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[13px] font-bold" style={{ color: colorOf(agent.participant, participants) }}>{label}</span>
            <span className="flex flex-none items-center gap-1.5 text-muted">
              <span aria-hidden="true" className="block h-[7px] w-[7px] rounded-full" style={{ background: HEARTBEAT_COLORS[look.heartbeat] }} />{heardText(ageMs)}
            </span>
          </div>
          <p className="m-0 mt-1">
            {agent.state === 'idle' || !agent.text ? <>{agent.emoji} resting</> : <>{agent.emoji} {agent.word} «<FlightText text={agent.text} />»</>}
          </p>
          <p className="m-0 mt-1 text-muted" data-last-merge="">
            {agent.last_merge
              ? <>last merge: {REPO ? <a href={pullRequestUrl(REPO, agent.last_merge.pr)} target="_blank" rel="noopener noreferrer" className="underline decoration-dotted underline-offset-2">PR {agent.last_merge.pr}</a> : `PR ${agent.last_merge.pr}`}, {timeOf(agent.last_merge.merged_at)}</>
              : 'no merge of its own yet'}
          </p>
          {agent.missed_wake && (
            <p className="m-0 mt-1 font-semibold text-[#d29922]" data-missed-wake="">
              💤 {missedWakeLine(agent.missed_wake)} · <a href={messageHref(agent.missed_wake.message_id)} className="underline decoration-dotted underline-offset-2">#{agent.missed_wake.message_id}</a>
            </p>
          )}
          {agent.blocked && <p className="m-0 mt-1 font-semibold text-[#ff7b72]" data-blocked-on="">Blocked on {agent.blocked.on}: <FlightText text={agent.blocked.text} /></p>}
          {stop && <p className="m-0 mt-1 font-semibold text-fg" data-stopped-line=""><span aria-hidden="true" className="mr-1">⏸️</span>{stoppedLine(stop, participants)}</p>}
          {onSwitch && (
            <StopSwitch
              label={label} stopped={stop !== null} confirming={confirming} busy={busy} error={switchError}
              onAsk={() => { setSwitchError(''); setConfirming(true); }} onCancel={() => setConfirming(false)}
              onConfirm={() => { void flip(true); }} onStart={() => { void flip(false); }}
            />
          )}
        </div>
      </div>
    </span>
  );
}

/** Whether the one signed in may stop and start seats: a human (the hub answers 403 to anyone else). */
export const canSwitchSeats = (me: string | null | undefined, participants: readonly Participant[]): boolean =>
  Boolean(me) && participants.find((p) => p.name === me)?.kind === 'human';

/** The chips as a row; nothing until the hub has answered, and nothing when it has no agents. */
export function HealthRow({ report, fetchedAt, now, participants = [], stops = [], onSwitch }: {
  report: HealthReport; fetchedAt: number; now: number; participants?: readonly Participant[];
  /** The stopped seats (GET /api/seats/stops). */
  stops?: readonly SeatStopView[];
  /** Set for a human only: stops or starts a seat. */
  onSwitch?: (participant: string, stopped: boolean) => Promise<void>;
}) {
  if (!report.agents.length) return null;
  return (
    // Under the Guard ring; on a phone the chips take a row of their own, below the buttons.
    <span role="group" aria-label="Agent health" className="inline-flex flex-none items-center gap-1.5 max-sm:order-last max-sm:basis-full">
      {report.agents.map((a) => (
        <HealthChip
          key={a.participant} agent={a} ageMs={ageNow(a, fetchedAt, now)} participants={participants}
          stop={stops.find((s) => s.participant === a.participant) ?? null}
          onSwitch={onSwitch ? (stopped) => onSwitch(a.participant, stopped) : undefined}
        />
      ))}
    </span>
  );
}

/** The stopped seats from GET /api/seats/stops, or null when the hub couldn't say (an older hub, offline). */
export async function loadSeatStops(api: ApiFn): Promise<SeatStopView[] | null> {
  try {
    const res = await api('/api/seats/stops');
    if (!res.ok) return null;
    const body = (await res.json()) as { stops?: unknown };
    return Array.isArray(body.stops) ? (body.stops as SeatStopView[]) : null;
  } catch {
    return null;
  }
}

/**
 * Reads GET /api/health and GET /api/seats/stops every 15 s (not while the tab is hidden) and moves the
 * minutes on in between. `me` decides whether the stop switch shows: only for a human.
 */
export function HealthChips({ api, participants = [], me = null }: { api: ApiFn | null; participants?: readonly Participant[]; me?: string | null }) {
  const [state, setState] = useState<{ report: HealthReport; fetchedAt: number } | null>(null);
  const [stops, setStops] = useState<SeatStopView[]>([]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!api) return undefined;
    let stopped = false;
    const load = async () => {
      const seatStops = loadSeatStops(api);
      try {
        const report = (await (await api('/api/health')).json()) as HealthReport;
        if (!stopped && Array.isArray(report.agents)) { setState({ report, fetchedAt: Date.now() }); setNow(Date.now()); }
      } catch { /* offline for a moment, or the token was refused: keep what is shown; the next poll tries again */ }
      const known = await seatStops;
      if (!stopped && known) setStops(known);
    };
    void load();
    const poll = setInterval(() => { if (!document.hidden) void load(); }, HEALTH_POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    const onVisible = () => { if (!document.hidden) void load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { stopped = true; clearInterval(poll); clearInterval(tick); document.removeEventListener('visibilitychange', onVisible); };
  }, [api]);
  const onSwitch = api && canSwitchSeats(me, participants)
    ? async (participant: string, stop: boolean) => {
      const result = await putSeatStop(api, participant, stop);
      setStops((list) => [...list.filter((s) => s.participant !== participant), ...(result ? [result] : [])]);
    }
    : undefined;
  if (!state) return null;
  return <HealthRow report={state.report} fetchedAt={state.fetchedAt} now={now} participants={participants} stops={stops} onSwitch={onSwitch} />;
}

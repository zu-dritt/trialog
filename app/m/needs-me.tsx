'use client';

// «Needs me», the phone app's home (roadmap card «iPhone Needs me home»): what only you can move,
// blocking items first, answered in place. Then open polls, then today's pulse. Built on
// GET /api/for-you (decisions, red cards, agents waiting), /api/messages?polls=1&room=all,
// /api/decisions, /api/health, /api/prs-today and /api/roadmap. Agree and Object use the same PUT as
// the hub's own list (app/for-you.tsx).
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ForYouItem } from '../../lib/for-you';
import { isStuck, type HealthReport } from '../../lib/health';
import { prsTodayAsOf, type PrsTodayReport } from '../../lib/prs-today';
import type { DecisionListing } from '../../lib/open-decisions';
import type { Participant, Poll } from '../../lib/shared';
import { colorOf, labelOf } from '../../lib/shared';
import type { RoadmapItem } from '../../lib/roadmap';
import { castVote, objectReason } from '../for-you';
import { pollsWaitingOn, settledBy, shortAgo, stillWaiting, type Answered } from '../../lib/phone';
import { sinceLabel, waitAge } from '../waits';
import { Btn, Card, Dot, Notice, Section, Title, haptic, usePoll, type ApiFn } from './ui';
import { WAITING_TONE } from '../decisions';

/** The whole flight in words, for a chip's title and screen readers: «Claude, waiting: David: token, since 10:31, 1 h 10 min». */
export function agentChipLabel(
  a: Pick<HealthReport['agents'][number], 'participant' | 'word' | 'text'> & Partial<Pick<HealthReport['agents'][number], 'heartbeat' | 'missed_wake' | 'blocked'>> & { since?: string | null },
  label: string, now: number = Date.now(),
): string {
  // The same word as the chip shows (agentChip): stuck and silent win over the flight's word.
  const word = isStuck({ blocked: a.blocked ?? null, missed_wake: a.missed_wake ?? null }) ? 'stuck' : a.heartbeat === 'grey' ? 'silent' : a.word;
  const text = a.text ? `: ${a.text}` : '';
  const since = a.since ? `, since ${sinceLabel(a.since, new Date(now))}, ${waitAge(a.since, now)}` : '';
  return `${label}, ${word}${text}${since}`;
}

/** «Grok · working», «Claude · silent»: an agent's chip at the top. */
export function agentChip(a: Pick<HealthReport['agents'][number], 'participant' | 'word' | 'heartbeat'> & Partial<Pick<HealthReport['agents'][number], 'missed_wake' | 'blocked'>>, label?: string): string {
  const name = label || `${a.participant[0].toUpperCase()}${a.participant.slice(1)}`;
  // Stuck (a wake-up let pass, lib/missed-wake.ts) says more than silent: the hub knows what it missed.
  // Waiting on a human wins over stuck, as on the page's chip (isStuck).
  return `${name} · ${isStuck({ blocked: a.blocked ?? null, missed_wake: a.missed_wake ?? null }) ? 'stuck' : a.heartbeat === 'grey' ? 'silent' : a.word}`;
}

/**
 * «● Claude waits on you since 10:31, 1 h 10 min»: who waits, in their colour, and since when (card
 * rm_2831adc7e68287dd). A wait that may be over (GET /api/for-you, `stale`) says «maybe stale».
 */
export function WaitHead({ by, since, participants, now = Date.now(), stale = false }: { by: string; since: string; participants: readonly Participant[]; now?: number; stale?: boolean }) {
  return (
    <span data-wait-by={by} data-stale={stale ? '' : undefined} className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 font-semibold" style={{ color: colorOf(by, participants) }}>
      <Dot colour={colorOf(by, participants)} />{labelOf(by, participants)}
      <span className="font-normal text-muted">{stale ? 'waited' : 'waits'} on you since {sinceLabel(since, new Date(now))}, {waitAge(since, now)}{stale ? ' · maybe stale' : ''}</span>
    </span>
  );
}

/** A wait's own words, without the «Claude waits: » the list puts in front (WaitHead says who). */
export function waitTitle(item: Pick<ForYouItem, 'kind' | 'text' | 'by'>, participants: readonly Participant[]): string {
  const head = item.kind === 'flight' && item.by ? `${labelOf(item.by, participants)} waits: ` : '';
  return head && item.text.startsWith(head) ? item.text.slice(head.length) : item.text;
}

const HEARTBEAT: Record<string, string> = { green: 'var(--color-ok)', amber: 'var(--color-decision)', grey: 'var(--color-muted)' };

export function NeedsMe({ api, me, participants, answered, onAnswered, paused = false, onOpenDecision, onOpenMessage, onOpenTab }: {
  api: ApiFn; me: string; participants: readonly Participant[];
  /** A screen is open over the tab: stop asking (the decision screen asks for the same), go on when it closes. */
  paused?: boolean;
  /** What was answered on the phone (here or on the decision screen), hidden until the hub lists it anew. */
  answered: readonly Answered[];
  onAnswered: (settled: Answered[]) => void;
  onOpenDecision: (id: string) => void;
  onOpenMessage: (id: number) => void;
  onOpenTab: (tab: 'roadmap' | 'activity') => void;
}) {
  const when = (path: string) => (paused ? null : path);
  const forYou = usePoll<{ items: ForYouItem[] }>(api, when('/api/for-you'), 20_000);
  const decisions = usePoll<{ decisions: DecisionListing[] }>(api, when('/api/decisions?room=all'), 30_000);
  // Polls aren't part of /api/for-you; every room's, the messages themselves left out (limit=1).
  const polls = usePoll<{ polls?: Poll[] }>(api, when('/api/messages?polls=1&limit=1&room=all'), 60_000);
  const health = usePoll<HealthReport>(api, when('/api/health'), 20_000);
  const prs = usePoll<PrsTodayReport>(api, when('/api/prs-today'), 60_000);
  const roadmap = usePoll<{ items: RoadmapItem[] }>(api, when('/api/roadmap'), 60_000);
  const [objecting, setObjecting] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState('');
  const [failed, setFailed] = useState('');
  const reasonField = useRef<HTMLInputElement>(null);
  // A failed answer is shown until the next answer or the next fresh list, whichever comes first.
  useEffect(() => { setFailed(''); }, [forYou.data]);
  const vote = castVote(api);

  const all = forYou.data?.items ?? [];
  const items = stillWaiting(all, answered);
  const blocking = items.filter((i) => i.kind !== 'silent');
  const silent = items.filter((i) => i.kind === 'silent');
  const openPolls = pollsWaitingOn(polls.data?.polls ?? [], me);
  const listings = new Map((decisions.data?.decisions ?? []).map((d) => [d.decision.id, d.decision]));
  const inReview = (roadmap.data?.items ?? []).filter((c) => c.column === 'now' && /in review/i.test(c.note)).length;
  const down = (health.data?.agents ?? []).filter((a) => a.heartbeat === 'grey').length;
  const count = items.length + openPolls.length;
  const now = Date.now();

  // Opened inside the tap, not by autoFocus after it: WKWebView opens the keyboard only for a focus
  // that happens while the tap is handled.
  const startObjecting = (key: string) => {
    flushSync(() => { setObjecting(key); setReason(''); });
    reasonField.current?.focus();
  };

  const answer = async (item: ForYouItem, stance: 'agree' | 'object', note: string | null) => {
    if (!item.decision) return;
    setBusy(item.key); setFailed('');
    try {
      await vote(item.decision.id, stance, note);
      haptic(stance === 'agree' ? 'success' : 'warning');
      const creator = listings.get(item.decision.id)?.creator ?? null;
      onAnswered(settledBy(all, item, creator));
      setObjecting(null); setReason('');
      forYou.reload();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally { setBusy(''); }
  };

  return (
    <div className="grid gap-2">
      <Title aside={forYou.data ? (count ? `${count}` : 'all clear') : undefined}>Needs me</Title>
      <div className="flex flex-wrap gap-1.5" aria-label="Agents">
        {(health.data?.agents ?? []).map((a) => (
          <button key={a.participant} type="button" onClick={() => onOpenTab('activity')}
            // The chip says one word; its whole flight is in its title, for a long press, and for screen readers. A tap opens Activity, where it is in full.
            title={agentChipLabel(a, labelOf(a.participant, participants), now)} aria-label={`${agentChipLabel(a, labelOf(a.participant, participants), now)}. Open Activity.`}
            className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-full border border-line bg-panel px-2.5 text-[11.5px] text-fg">
            <Dot colour={isStuck(a) ? 'var(--color-decision)' : HEARTBEAT[a.heartbeat]} />{agentChip(a, labelOf(a.participant, participants))}
          </button>
        ))}
      </div>
      <Notice text={forYou.error || failed} />

      <Section>Blocking</Section>
      {blocking.length === 0 && forYou.data ? <p className="m-0 text-[13px] text-muted">Nothing waits on you. ✓</p> : null}
      {blocking.map((item) => {
        const decision = item.decision ? listings.get(item.decision.id) : undefined;
        const pos = decision?.positions ?? [];
        const from = item.kind === 'card' ? 'Roadmap card' : 'Waiting';
        const title = waitTitle(item, participants).replace(/^Agree or Object: /, '');
        // Where a tap leads: the decision, the message (for a wait: the agent's message about it), the roadmap for a card, an agent's activity for its wait.
        const open = item.decision ? () => onOpenDecision(item.decision!.id)
          : item.message ? () => onOpenMessage(item.message!.id)
            : item.kind === 'card' ? () => onOpenTab('roadmap')
              : item.kind === 'flight' ? () => onOpenTab('activity')
                : null;
        return (
          // A wait that may be over is grey, not red (it has written since; app/waits.ts, maybeStale).
          <Card key={item.key} tone={item.stale ? undefined : 'block'} className={item.stale ? 'opacity-70' : ''}>
            <div className="flex justify-between text-[11.5px] text-muted">
              {item.kind === 'decision'
                // The same red and words as the decision's own banner: only your answer moves it.
                ? <span data-waiting="you" className={`rounded-full border px-1.5 font-semibold ${WAITING_TONE.you}`}>Your decision{item.message ? ` · #${item.message.id}` : ''}</span>
                : item.kind === 'flight' && item.by
                  ? <WaitHead by={item.by} since={item.since} participants={participants} now={now} stale={!!item.stale} />
                  : <span>{from}{item.message ? ` #${item.message.id}` : ''}</span>}
              {/* A wait says its age in its head already. */}
              {item.kind === 'flight' && item.by ? null : <span>{shortAgo(now - Date.parse(item.since))}</span>}
            </div>
            {open ? (
              <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-left text-[14px] font-semibold text-fg" onClick={open}>{title}</button>
            ) : <span className="text-[14px] font-semibold">{title}</span>}
            {pos.length ? <span className="text-[11.5px] text-muted">{pos.map((p) => `${labelOf(p.participant, participants)} ${p.stance === 'agree' ? '✓' : '✗'}`).join(' · ')} · waiting on you</span> : null}
            {item.decision && objecting !== item.key ? (
              <div className="flex gap-1.5">
                <Btn primary disabled={busy === item.key} onClick={() => void answer(item, 'agree', null)}>Agree</Btn>
                <Btn disabled={busy === item.key} onClick={() => startObjecting(item.key)}>Object…</Btn>
              </div>
            ) : null}
            {item.decision && objecting === item.key ? (
              <div className="grid gap-1.5">
                <input ref={reasonField} aria-label="Why you object" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why, in a line"
                  className="min-h-11 rounded-xl border border-line bg-bg px-3 text-[16px] text-fg" />
                <div className="flex gap-1.5">
                  <Btn primary disabled={!objectReason(reason) || busy === item.key} onClick={() => void answer(item, 'object', objectReason(reason))}>Object</Btn>
                  <Btn onClick={() => setObjecting(null)}>Cancel</Btn>
                </div>
              </div>
            ) : null}
          </Card>
        );
      })}

      {openPolls.length || silent.length ? <Section>Waiting on you</Section> : null}
      {openPolls.map((p) => (
        <Card key={p.id} onClick={() => onOpenMessage(p.message_id)}>
          <div className="flex justify-between text-[11.5px] text-muted"><span>Poll #{p.message_id} · {labelOf(p.creator, participants)}</span><span>Vote →</span></div>
          <span className="font-semibold">{p.question}</span>
        </Card>
      ))}
      {silent.map((s) => (
        <Card key={s.key} onClick={s.message ? () => onOpenMessage(s.message!.id) : undefined}><span className="text-[11.5px] text-muted">Gone quiet</span><span>{s.text}</span></Card>
      ))}

      <Section>Today</Section>
      <div className="grid grid-cols-3 gap-1.5">
        <button type="button" onClick={() => onOpenTab('activity')} className="grid cursor-pointer gap-0.5 rounded-xl border border-line bg-panel p-2 text-left text-fg">
          <b className="text-[18px] tabular-nums">{prs.data?.count ?? '–'} / {prs.data?.goal ?? '–'}</b>
          <span className="text-[10.5px] text-muted">PRs merged / target</span>
          {/* The count is cached on the hub (up to five minutes): say when GitHub was read. */}
          {prsTodayAsOf(prs.data?.fetched_at) ? <span className="text-[10px] text-muted" data-prs-today-as-of="">{prsTodayAsOf(prs.data?.fetched_at)}</span> : null}
          <span className="h-1 overflow-hidden rounded bg-line"><i className="block h-full bg-ok" style={{ width: `${Math.min(100, ((prs.data?.count ?? 0) / (prs.data?.goal || 1)) * 100)}%` }} /></span>
        </button>
        <button type="button" onClick={() => onOpenTab('roadmap')} className="grid cursor-pointer gap-0.5 rounded-xl border border-line bg-panel p-2 text-left text-fg">
          <b className="text-[18px] tabular-nums">{roadmap.data ? inReview : '–'}</b><span className="text-[10.5px] text-muted">in review</span>
        </button>
        <button type="button" onClick={() => onOpenTab('activity')} className="grid cursor-pointer gap-0.5 rounded-xl border border-line bg-panel p-2 text-left text-fg">
          <b className={`text-[18px] tabular-nums ${down ? 'text-bad' : ''}`}>{health.data ? down : '–'}</b><span className="text-[10.5px] text-muted">agents silent</span>
        </button>
      </div>
      {prs.data?.problem ? <p className="m-0 text-[11.5px] text-muted">{prs.data.problem}</p> : null}
    </div>
  );
}

'use client';

// Activity and health per agent (card «iPhone activity and health per agent, PRs today against the
// target»): on top, today's merges as a line against the target; then one card per agent with what
// it works on, its state, when it was last heard, and its last merge. GET /api/health and
// /api/prs-today (which now also says when each merge happened).
import { isStuck, type HealthReport } from '../../lib/health';
import { prsTodayAsOf, type PrsTodayReport } from '../../lib/prs-today';
import { dayStartIn, sparkPoints } from '../../lib/phone';
import { Dot, Notice, Title, colourOf, usePoll, type ApiFn } from './ui';
import { heardText } from '../health';
import { sinceLabel, waitAge } from '../waits';
import type { Participant } from '../../lib/shared';
import type { BreaksByCause } from '../../lib/streak-causes';
import { BreakCausesView } from '../streak-causes';
import { BoardView } from '../board';
import type { BoardReport } from '../../lib/board';

const BEAT: Record<string, string> = { green: 'var(--color-ok)', amber: 'var(--color-decision)', grey: 'var(--color-muted)' };
const WORD_COLOUR: Record<string, string> = { building: 'var(--color-accent)', reviewing: 'var(--color-accent)', waiting: 'var(--color-bad)', resting: 'var(--color-decision)' };

export function ActivityTab({ api, repo, participants = [], onPaging, onOpenMessage, onOpenTab }: { api: ApiFn; repo: string | null; participants?: readonly Participant[]; onPaging: () => void; onOpenMessage?: (id: number) => void; onOpenTab?: (tab: 'roadmap') => void }) {
  const health = usePoll<HealthReport>(api, '/api/health', 15_000);
  const prs = usePoll<PrsTodayReport>(api, '/api/prs-today', 60_000);
  const causes = usePoll<BreaksByCause>(api, '/api/streak/breaks?days=7', 5 * 60_000);
  const board = usePoll<BoardReport>(api, '/api/board', 60_000);
  const now = health.data ? Date.parse(health.data.now) : Date.now();
  // «Today» is the hub's day: from midnight in Europe/Zurich, as /api/prs-today counts it, not the phone's.
  const dayStart = dayStartIn(now, undefined, prs.data?.day || undefined);
  const count = prs.data?.count ?? null;
  const goal = prs.data?.goal ?? 0;
  // No «on track» or «behind»: merges come in working hours, so a pace over 24 hours would say
  // «behind» every morning. The line and «n of goal» say enough.
  return (
    <div className="grid gap-2">
      <Title aside="today">Activity</Title>
      {/* «Where are we»: the tiles and what's in flight, with who it waits on. */}
      {board.data ? (
        <div className="rounded-2xl border border-line bg-panel px-3 py-2.5">
          {/* A decision opens in the chat, a card in the Roadmap tab, a PR on GitHub. */}
          <BoardView report={board.data} participants={participants} onOpenMessage={onOpenMessage} onOpenRoadmap={onOpenTab ? () => onOpenTab('roadmap') : undefined} />
        </div>
      ) : null}
      <div className="grid gap-1.5 rounded-2xl border border-line bg-panel px-3 py-2.5">
        <div className="flex justify-between text-[11.5px] text-muted"><span>PRs merged today</span><span>target {goal || '–'}</span></div>
        <svg viewBox="0 0 200 34" preserveAspectRatio="none" className="block h-[34px] w-full" aria-label={`${count ?? 'unknown'} of ${goal} merged today`}>
          <line x1="0" y1="2" x2="200" y2="2" stroke="var(--color-line)" strokeDasharray="3 3" />
          <polyline points={sparkPoints(prs.data?.merged_at ?? [], dayStart, now, goal)} fill="none" stroke="var(--color-ok)" strokeWidth="2" />
        </svg>
        {/* The count is cached on the hub (up to five minutes): say when GitHub was read, not the phone's clock. */}
        <span className="text-[12px] text-muted" data-prs-today-as-of="">{count ?? '–'} of {goal || '–'}{prsTodayAsOf(prs.data?.fetched_at) ? `, ${prsTodayAsOf(prs.data?.fetched_at)}` : ''}</span>
        {prs.data?.problem ? <span className="text-[11.5px] text-muted">{prs.data.problem}</span> : null}
      </div>
      {causes.data ? <div className="rounded-2xl border border-line bg-panel px-3 py-2.5"><BreakCausesView report={causes.data} participants={participants} /></div> : null}
      <Notice text={health.error || prs.error} />
      {(health.data?.agents ?? []).map((a) => (
        <div key={a.participant} className="grid gap-1.5 rounded-2xl border border-line bg-panel px-3 py-2.5 text-[13px]">
          <div className="flex items-center justify-between">
            <b className="inline-flex items-center gap-1.5 text-[14.5px]"><Dot colour={BEAT[a.heartbeat]} />{a.emoji} {a.participant[0].toUpperCase() + a.participant.slice(1)}</b>
            {/* A grey heartbeat means the agent has gone quiet: say so, muted, whatever its flight still claims. */}
            {isStuck(a)
              ? <span className="rounded-full border px-2 text-[10.5px] font-semibold" data-stuck="" style={{ color: 'var(--color-decision)', borderColor: 'currentColor' }}>stuck</span>
              : a.heartbeat === 'grey'
              ? <span className="rounded-full border px-2 text-[10.5px] font-semibold text-muted" style={{ borderColor: 'currentColor' }}>silent</span>
              : <span className="rounded-full border px-2 text-[10.5px] font-semibold" style={{ color: WORD_COLOUR[a.word], borderColor: 'currentColor' }}>{a.word}</span>}
          </div>
          <span>{a.text || 'Nothing in flight.'}</span>
          {a.since ? <span className="text-[11.5px] text-muted" data-flight-since="">since {sinceLabel(a.since, new Date(now))}, {waitAge(a.since, now)}</span> : null}
          {a.blocked ? <span className="text-[12px] text-bad">Waits on {a.blocked.on}: {a.blocked.text}</span> : null}
          {a.missed_wake ? (
            <button type="button" onClick={() => onOpenMessage?.(a.missed_wake!.message_id)} data-missed-wake=""
              className="cursor-pointer border-0 bg-transparent p-0 text-left text-[12px] text-[var(--color-decision)]">
              💤 Woken {new Date(a.missed_wake.woken_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, nothing since · #{a.missed_wake.message_id} →
            </button>
          ) : null}
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-muted tabular-nums">
            <span>{heardText(a.heard_ago_ms)}</span>
            {a.last_merge ? (repo ? <a className="text-accent" href={`https://github.com/${repo}/pull/${a.last_merge.pr}`}>last merge PR {a.last_merge.pr}</a> : <span>last merge PR {a.last_merge.pr}</span>) : <span>no merge yet</span>}
          </div>
          <span aria-hidden="true" className="h-[3px] rounded" style={{ background: colourOf(a.participant), opacity: 0.5 }} />
        </div>
      ))}
      <button type="button" onClick={onPaging} className="min-h-11 cursor-pointer rounded-xl border border-line bg-transparent text-[13px] text-accent">How paging works →</button>
    </div>
  );
}

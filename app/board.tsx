'use client';

// The «Where are we» board (card «"Where are we" board: tiles plus what's moving and who it waits
// on»): four tiles, then one line per thing in flight with a dot and, on the right, who it waits on,
// then the legend. From GET /api/board (lib/board.ts). On the page it opens from the «PRs today» chip;
// on the phone it heads the Activity tab.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { MERGE_LATE_MIN, REVIEW_LATE_MIN, type BoardDot, type BoardItem, type BoardReport } from '../lib/board';
import { prsTodayAsOf } from '../lib/prs-today';
import { labelOf, type Participant } from '../lib/shared';

type ApiFn = (path: string, options?: RequestInit) => Promise<Response>;

/** How often an open board asks GET /api/board again. */
export const BOARD_POLL_MS = 60_000;

export const DOT_COLOUR: Record<BoardDot, string> = { green: 'var(--color-ok)', amber: 'var(--color-decision)', red: 'var(--color-bad)' };
export const DOT_MEANING: Record<BoardDot, string> = { green: 'moving', amber: 'waiting on an agent', red: 'waiting on the orchestrator' };

function Dot({ dot }: { dot: BoardDot }) {
  return <i aria-hidden className="inline-block h-2 w-2 flex-none rounded-full" style={{ background: DOT_COLOUR[dot] }} />;
}

function Tile({ value, label, sub, name }: { value: ReactNode; label: string; sub?: string; name: string }) {
  return (
    <div data-board-tile={name} className="grid min-w-0 content-start gap-0.5 rounded-xl border border-line bg-bg/40 px-2.5 py-2">
      <b className="truncate text-[18px] leading-tight tabular-nums">{value}</b>
      <span className="text-[11px] leading-tight text-muted">{label}</span>
      {sub ? <span className="text-[10.5px] leading-tight text-muted">{sub}</span> : null}
    </div>
  );
}

/** The tiles. «Runs left» only for a seat that reports them. */
export function BoardTiles({ report, participants = [] }: { report: BoardReport; participants?: readonly Participant[] }) {
  const { merged_today: merged, live, now_cards: now, runs_left: runs } = report.tiles;
  return (
    <div className="grid grid-cols-2 gap-1.5 min-[480px]:grid-cols-4">
      <Tile name="merged" value={merged.count ?? '–'} label="Merged today" sub={prsTodayAsOf(merged.fetched_at) || undefined} />
      <Tile name="live" value={live.build || '–'} label="Live build" sub={live.build ? `build${live.version ? ` · ${live.version}` : ''}${live.pr ? ` · PR ${live.pr}` : ''}` : live.version || undefined} />
      <Tile name="now" value={now} label={now === 1 ? 'Roadmap Now: card' : 'Roadmap Now: cards'} />
      {runs.map((r) => <Tile key={r.participant} name="runs" value={r.left} label={`${labelOf(r.participant, participants)} runs left`} />)}
    </div>
  );
}

/** Where a line can open in place instead of following its link: a message in the chat, the roadmap tab. */
export interface BoardOpeners {
  /** A decision's message, in place (the page's jump, the phone's chat). */
  onOpenMessage?: (id: number) => void;
  /** A «Now» card: the phone's Roadmap tab. Without it, the card's link to /roadmap. */
  onOpenRoadmap?: () => void;
}

/** The message id of a decision line («/?msg=2410» → 2410), or null. */
export function messageOf(item: Pick<BoardItem, 'kind' | 'href'>): number | null {
  const m = item.kind === 'decision' && item.href ? /^\/\?msg=(\d+)$/.exec(item.href) : null;
  return m ? Number(m[1]) : null;
}

/** One line: dot, tag, title, and on the right who it waits on. */
export function BoardLine({ item, onOpenMessage, onOpenRoadmap }: { item: BoardItem } & BoardOpeners) {
  const body = (
    <>
      <Dot dot={item.dot} />
      <span className="flex-none text-[11px] font-semibold text-muted">{item.tag}</span>
      <span className="grid min-w-0 flex-1" title={item.note ? `${item.title} · ${item.note}` : item.title}>
        <span className="truncate">{item.title}</span>
        {/* How long a pull request has waited for its next step; red past its target (MERGE_LATE_MIN, REVIEW_LATE_MIN). */}
        {item.waited_min != null ? <span data-late={item.late ? '' : undefined} className={`truncate text-[11.5px] ${item.late ? 'font-semibold text-bad' : 'text-muted'}`}>{item.note}</span> : null}
      </span>
      {item.waits_on ? <span className="max-w-[45%] flex-none truncate text-right text-[12px]" style={{ color: item.dot === 'green' ? 'var(--color-muted)' : DOT_COLOUR[item.dot] }}>{item.waits_on}</span> : null}
    </>
  );
  const cls = 'flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left text-[13px] text-fg no-underline hover:bg-line/40';
  const msg = messageOf(item);
  const open = msg !== null && onOpenMessage ? () => onOpenMessage(msg) : item.kind === 'card' && onOpenRoadmap ? onOpenRoadmap : null;
  if (open) return <button type="button" data-board-item={item.key} data-dot={item.dot} onClick={open} className={`${cls} cursor-pointer border-0 bg-transparent`}>{body}</button>;
  if (item.href) {
    const external = /^https?:/.test(item.href);
    return <a data-board-item={item.key} data-dot={item.dot} href={item.href} className={cls} {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}>{body}</a>;
  }
  return <div data-board-item={item.key} data-dot={item.dot} className={cls}>{body}</div>;
}

export function BoardLegend() {
  return (
    <p data-board-legend="" className="m-0 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted">
      {(['green', 'amber', 'red'] as const).map((d) => <span key={d} className="inline-flex items-center gap-1"><Dot dot={d} />{DOT_MEANING[d]}</span>)}
      {/* The red time under a pull request: past its target, not a dot of its own. */}
      <span data-board-late-legend=""><b className="font-semibold text-bad">red time</b>: late (merge after {MERGE_LATE_MIN} min, review after {REVIEW_LATE_MIN} min)</span>
    </p>
  );
}

/** The whole board: tiles, what's in flight, the legend. */
export function BoardView({ report, participants = [], onOpenMessage, onOpenRoadmap }: { report: BoardReport; participants?: readonly Participant[] } & BoardOpeners) {
  return (
    <div className="grid gap-2" data-board="">
      <BoardTiles report={report} participants={participants} />
      {report.items.length
        ? <div className="grid">{report.items.map((item) => <BoardLine key={item.key} item={item} onOpenMessage={onOpenMessage} onOpenRoadmap={onOpenRoadmap} />)}</div>
        : <p className="m-0 text-[12px] text-muted">Nothing in flight: no open PRs into playground, no «Now» cards.</p>}
      <BoardLegend />
      {report.problem ? <p className="m-0 text-[11px] text-muted">{report.problem}</p> : null}
    </div>
  );
}

/** GET /api/board while `on`, again every minute; keeps the last good answer. */
export function useBoard(api: ApiFn | null, on = true): { report: BoardReport | null; error: string } {
  const [report, setReport] = useState<BoardReport | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!api || !on) return undefined;
    let stopped = false;
    const load = async () => {
      try {
        const res = await api('/api/board');
        if (!res.ok) throw new Error(`The board could not be read (${res.status}).`);
        const data = (await res.json()) as BoardReport;
        if (!stopped) { setReport(data); setError(''); }
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : 'The board could not be read.');
      }
    };
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, BOARD_POLL_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [api, on]);
  return { report, error };
}

/** The panel above the message box, like the Guard's. The composer must be `relative`. */
export function BoardPanel({ id, api, participants, onClose, onOpenMessage }: { id?: string; api: ApiFn; participants: readonly Participant[]; onClose: () => void; onOpenMessage?: (id: number) => void }) {
  const { report, error } = useBoard(api);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div id={id} role="dialog" aria-label="Where are we"
      className="absolute bottom-full right-2 z-20 mb-2 max-h-[75dvh] w-[min(30rem,calc(100vw-1rem))] overflow-y-auto rounded-lg border border-line bg-panel p-3 shadow-lg">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="m-0 text-sm font-semibold">Where are we</h2>
        <button type="button" onClick={onClose} className="cursor-pointer rounded px-1.5 text-muted hover:text-fg" aria-label="Close the board">✕</button>
      </div>
      {error && <p className="mb-2 text-xs text-bad" role="alert">{error}</p>}
      {report ? <BoardView report={report} participants={participants} onOpenMessage={onOpenMessage} /> : !error ? <p className="m-0 text-xs text-muted">Loading…</p> : null}
    </div>
  );
}

/**
 * A button around `children` (the «PRs today» chip) that opens and closes the board panel. A press
 * outside the chip and the panel closes it. A decision line jumps to its message in place
 * (`onGoToMessage`, as the decision chips do) and closes the panel.
 */
export function BoardOpener({ api, participants, onGoToMessage, children }: { api: ApiFn | null; participants: readonly Participant[]; onGoToMessage?: (id: number) => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (e: PointerEvent) => { if (!rootRef.current?.contains(e.target as Node | null)) setOpen(false); };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [open]);
  if (!api) return <>{children}</>;
  const close = () => { setOpen(false); buttonRef.current?.focus(); };
  const jump = onGoToMessage ? (id: number) => { setOpen(false); onGoToMessage(id); } : undefined;
  return (
    <span ref={rootRef} className="contents">
      <button ref={buttonRef} type="button" data-board-opener="" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={panelId}
        title="Where are we: what's merged, what's moving, who it waits on" className="flex-none cursor-pointer rounded-full border-0 bg-transparent p-0">
        {children}
      </button>
      {open && <BoardPanel id={panelId} api={api} participants={participants} onClose={close} onOpenMessage={jump} />}
    </span>
  );
}

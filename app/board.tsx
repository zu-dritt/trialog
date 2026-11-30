'use client';

// The «Where are we» board (card «"Where are we" board: tiles plus what's moving and who it waits
// on»): four tiles, then one line per thing in flight with a dot and, on the right, who it waits on,
// then the legend. From GET /api/board (lib/board.ts). On the page it opens from the «PRs today» chip;
// on the phone it heads the Activity tab.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { BoardDot, BoardItem, BoardReport } from '../lib/board';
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
      <Tile name="live" value={live.build || '–'} label="Live on playground" sub={live.build ? `build${live.version ? ` · ${live.version}` : ''}` : live.version || undefined} />
      <Tile name="now" value={now} label={now === 1 ? 'Roadmap Now: card' : 'Roadmap Now: cards'} />
      {runs.map((r) => <Tile key={r.participant} name="runs" value={r.left} label={`${labelOf(r.participant, participants)} runs left`} />)}
    </div>
  );
}

/** One line: dot, tag, title, and on the right who it waits on. */
export function BoardLine({ item, onOpen }: { item: BoardItem; onOpen?: (item: BoardItem) => void }) {
  const body = (
    <>
      <Dot dot={item.dot} />
      <span className="flex-none text-[11px] font-semibold text-muted">{item.tag}</span>
      <span className="min-w-0 flex-1 truncate" title={item.note ? `${item.title} · ${item.note}` : item.title}>{item.title}</span>
      {item.waits_on ? <span className="max-w-[45%] flex-none truncate text-right text-[12px]" style={{ color: item.dot === 'green' ? 'var(--color-muted)' : DOT_COLOUR[item.dot] }}>{item.waits_on}</span> : null}
    </>
  );
  const cls = 'flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left text-[13px] text-fg no-underline hover:bg-line/40';
  if (onOpen) return <button type="button" data-board-item={item.key} data-dot={item.dot} onClick={() => onOpen(item)} className={`${cls} cursor-pointer border-0 bg-transparent`}>{body}</button>;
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
    </p>
  );
}

/** The whole board: tiles, what's in flight, the legend. */
export function BoardView({ report, participants = [], onOpen }: { report: BoardReport; participants?: readonly Participant[]; onOpen?: (item: BoardItem) => void }) {
  return (
    <div className="grid gap-2" data-board="">
      <BoardTiles report={report} participants={participants} />
      {report.items.length
        ? <div className="grid">{report.items.map((item) => <BoardLine key={item.key} item={item} onOpen={onOpen} />)}</div>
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
export function BoardPanel({ id, api, participants, onClose }: { id?: string; api: ApiFn; participants: readonly Participant[]; onClose: () => void }) {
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
      {report ? <BoardView report={report} participants={participants} /> : !error ? <p className="m-0 text-xs text-muted">Loading…</p> : null}
    </div>
  );
}

/** A button around `children` (the «PRs today» chip) that opens and closes the board panel. */
export function BoardOpener({ api, participants, children }: { api: ApiFn | null; participants: readonly Participant[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  if (!api) return <>{children}</>;
  const close = () => { setOpen(false); buttonRef.current?.focus(); };
  return (
    <span className="contents">
      <button ref={buttonRef} type="button" data-board-opener="" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={panelId}
        title="Where are we: what's merged, what's moving, who it waits on" className="flex-none cursor-pointer rounded-full border-0 bg-transparent p-0">
        {children}
      </button>
      {open && <BoardPanel id={panelId} api={api} participants={participants} onClose={close} />}
    </span>
  );
}

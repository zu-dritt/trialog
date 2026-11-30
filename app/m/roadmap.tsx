'use client';

// The roadmap on a phone (card «iPhone roadmap: Now and Next first»): Now, then Next, both open;
// Later and Done are folded below, closed until you tap them. Each card shows who owns and reviews it, its brain (from the note), its pull request and
// how far along it is. Tap to open the description; «Move» puts it in another column with the
// hub's own PATCH. Live through the roadmap's polling (GET /api/roadmap).
import { useEffect, useState } from 'react';
import type { RoadmapItem } from '../../lib/roadmap';
import { brainOf, noteWithoutBrain, phoneColumns, prOf } from '../../lib/phone';
import { pullRequestUrl } from '../links';
import { Btn, Dot, Notice, Title, colourOf, haptic, usePoll, type ApiFn } from './ui';

type Col = 'now' | 'next' | 'later' | 'done';
const cap = (n: string) => n[0].toUpperCase() + n.slice(1);
const NAMES: Record<Col, string> = { now: 'Now', next: 'Next', later: 'Later', done: 'Done' };
const MOVES: Col[] = ['now', 'next', 'later', 'done'];
/** Done can be long: the phone shows the most recent ones, the full hub the rest. */
const DONE_SHOWN = 30;

export function RoadmapTab({ api, repo, onVoice }: { api: ApiFn; repo: string | null; onVoice: () => void }) {
  const { data, error, reload } = usePoll<{ items: RoadmapItem[] }>(api, '/api/roadmap', 15_000);
  const [failed, setFailed] = useState('');
  // The card being moved: its buttons wait, so a double tap sends one PATCH, not two.
  const [busy, setBusy] = useState<string | null>(null);
  // A failed move is shown until the next fresh list.
  useEffect(() => { setFailed(''); }, [data]);

  const move = async (item: RoadmapItem, to: Col) => {
    if (busy) return;
    setBusy(item.id); setFailed('');
    try {
      await api(`/api/roadmap/${item.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ column: to }) });
      haptic('light');
      reload();
    } catch (e) { setFailed(e instanceof Error ? e.message : String(e)); } finally { setBusy(null); }
  };
  return <RoadmapBoard items={data?.items ?? null} repo={repo} error={error || failed} busy={busy} onMove={(i, to) => void move(i, to)} onVoice={onVoice} />;
}

/** The board itself, from a list of cards: Now and Next open, Later and Done folded (or `open` to start unfolded). */
export function RoadmapBoard({ items, repo, error, busy, onMove, onVoice, open: startOpen = [] }: {
  items: readonly RoadmapItem[] | null; repo: string | null; error: string; busy: string | null;
  onMove: (item: RoadmapItem, to: Col) => void; onVoice: () => void; open?: readonly Col[];
}) {
  const [card, setCard] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<Col>>(new Set(startOpen));
  const cols = phoneColumns(items ?? []);
  const fold = (c: Col) => setUnfolded((cur) => { const next = new Set(cur); if (next.has(c)) next.delete(c); else next.add(c); return next; });

  const cardView = (c: RoadmapItem) => {
    const brain = brainOf(c.note);
    const pr = prOf(c.note);
    const rest = noteWithoutBrain(c.note);
    const expanded = card === c.id;
    return (
      <article key={c.id} className="grid gap-1.5 rounded-2xl border border-line bg-panel px-3 py-2.5 text-[13.5px]">
        <div className="flex justify-between gap-2 text-[11.5px] text-muted">
          <span className="inline-flex items-center gap-1.5">
            {c.owner ? <><Dot colour={colourOf(c.owner)} />{cap(c.owner)}</> : 'Unclaimed'}{c.reviewer ? ` · review ${cap(c.reviewer)}` : ''}
          </span>
          {pr && repo ? <a href={pullRequestUrl(repo, pr)} className="text-accent">PR {pr}</a> : pr ? <span>PR {pr}</span> : null}
        </div>
        <button type="button" aria-expanded={expanded} onClick={() => setCard(expanded ? null : c.id)}
          className="cursor-pointer border-0 bg-transparent p-0 text-left text-[14.5px] font-semibold text-fg">{c.title}</button>
        {brain ? <span className="font-mono text-[10.5px] text-muted">Brain: {brain}</span> : null}
        {rest ? <span className="text-[12px] text-muted">{rest}</span> : null}
        {c.progress !== null && c.column !== 'done' ? (
          <span role="progressbar" aria-label="Progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={c.progress} className="h-[5px] overflow-hidden rounded bg-line">
            <i className="block h-full bg-accent" style={{ width: `${c.progress}%` }} />
          </span>
        ) : null}
        {expanded ? (
          <div className="grid gap-2">
            {c.description ? <p className="m-0 whitespace-pre-wrap text-[13px]">{c.description}</p> : null}
            {c.status ? <p className="m-0 text-[12px] text-muted">Status: {c.status}</p> : null}
            <div className="flex flex-wrap gap-1.5">
              {MOVES.filter((x) => x !== c.column).map((x) => <Btn key={x} disabled={busy !== null} onClick={() => onMove(c, x)}>{busy === c.id ? 'Moving…' : `Move to ${NAMES[x]}`}</Btn>)}
            </div>
          </div>
        ) : null}
      </article>
    );
  };

  const section = (c: 'now' | 'next') => (
    <section key={c} aria-label={NAMES[c]} className="grid gap-2">
      <h2 className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">{NAMES[c]} · {cols[c].length}</h2>
      {items && !cols[c].length ? <p className="m-0 text-[13px] text-muted">Nothing in {NAMES[c]}.</p> : null}
      {cols[c].map(cardView)}
    </section>
  );

  const folded = (c: 'later' | 'done') => {
    const all = cols[c];
    if (!all.length) return null;
    const shown = c === 'done' ? all.slice(0, DONE_SHOWN) : all;
    const isOpen = unfolded.has(c);
    return (
      <section key={c} aria-label={NAMES[c]} className="grid gap-2">
        <button type="button" aria-expanded={isOpen} onClick={() => fold(c)}
          className="flex min-h-11 cursor-pointer items-center justify-between rounded-xl border border-line bg-panel px-3 text-[13px] font-semibold text-fg">
          <span>{NAMES[c]} · {all.length}</span><span aria-hidden="true" className="text-muted">{isOpen ? '▾' : '▸'}</span>
        </button>
        {isOpen ? shown.map(cardView) : null}
        {isOpen && c === 'done' && all.length > DONE_SHOWN ? <p className="m-0 text-[12px] text-muted">and {all.length - DONE_SHOWN} more, <a href="/roadmap" className="text-accent">on the full hub</a></p> : null}
      </section>
    );
  };

  return (
    <div className="grid gap-3">
      <Title aside={<button type="button" onClick={onVoice} className="min-h-9 cursor-pointer border-0 bg-transparent text-[11.5px] uppercase tracking-wider text-accent">+ by voice</button>}>Roadmap</Title>
      <Notice text={error} />
      {section('now')}
      {section('next')}
      {folded('later')}
      {folded('done')}
    </div>
  );
}

'use client';

// The roadmap on a phone (card «iPhone roadmap: Now and Next first»): Now first, then Next and
// Done. Each card shows who owns and reviews it, its brain (from the note), its pull request and
// how far along it is. Tap to open the description; «Move» puts it in another column with the
// hub's own PATCH. Live through the roadmap's polling (GET /api/roadmap).
import { useEffect, useState } from 'react';
import type { RoadmapItem } from '../../lib/roadmap';
import { brainOf, noteWithoutBrain, phoneColumns, prOf } from '../../lib/phone';
import { pullRequestUrl } from '../links';
import { Btn, Dot, Notice, Title, colourOf, haptic, usePoll, type ApiFn } from './ui';

type Col = 'now' | 'next' | 'done';
const cap = (n: string) => n[0].toUpperCase() + n.slice(1);
const NAMES: Record<Col, string> = { now: 'Now', next: 'Next', done: 'Done' };
/** Done can be long: the phone shows the most recent ones, the full hub the rest. */
const DONE_SHOWN = 30;

export function RoadmapTab({ api, repo, onVoice }: { api: ApiFn; repo: string | null; onVoice: () => void }) {
  const { data, error, reload } = usePoll<{ items: RoadmapItem[] }>(api, '/api/roadmap', 15_000);
  const [col, setCol] = useState<Col>('now');
  const [open, setOpen] = useState<string | null>(null);
  const [failed, setFailed] = useState('');
  // The card being moved: its buttons wait, so a double tap sends one PATCH, not two.
  const [busy, setBusy] = useState<string | null>(null);
  const cols = phoneColumns(data?.items ?? []);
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

  const list = col === 'done' ? cols.done.slice(0, DONE_SHOWN) : cols[col];
  const moreDone = cols.done.length - DONE_SHOWN;
  return (
    <div className="grid gap-2">
      <Title aside={<button type="button" onClick={onVoice} className="min-h-9 cursor-pointer border-0 bg-transparent text-[11.5px] uppercase tracking-wider text-accent">+ by voice</button>}>Roadmap</Title>
      <div role="tablist" className="grid grid-cols-3 rounded-xl border border-line bg-panel p-[3px] text-[13px]">
        {(['now', 'next', 'done'] as Col[]).map((c) => (
          <button key={c} type="button" role="tab" aria-selected={col === c} onClick={() => setCol(c)}
            className={`min-h-9 cursor-pointer rounded-lg border-0 ${col === c ? 'bg-accent font-semibold text-bg' : 'bg-transparent text-fg'}`}>
            {NAMES[c]}{c !== 'done' ? ` · ${cols[c].length}` : ''}
          </button>
        ))}
      </div>
      <Notice text={error || failed} />
      {data && !list.length ? <p className="m-0 text-[13px] text-muted">Nothing in {NAMES[col]}.</p> : null}
      {list.map((c) => {
        const brain = brainOf(c.note);
        const pr = prOf(c.note);
        const rest = noteWithoutBrain(c.note);
        const expanded = open === c.id;
        return (
          <article key={c.id} className="grid gap-1.5 rounded-2xl border border-line bg-panel px-3 py-2.5 text-[13.5px]">
            <div className="flex justify-between gap-2 text-[11.5px] text-muted">
              <span className="inline-flex items-center gap-1.5">
                {c.owner ? <><Dot colour={colourOf(c.owner)} />{cap(c.owner)}</> : 'Unclaimed'}{c.reviewer ? ` · review ${cap(c.reviewer)}` : ''}
              </span>
              {pr && repo ? <a href={pullRequestUrl(repo, pr)} className="text-accent">PR {pr}</a> : pr ? <span>PR {pr}</span> : null}
            </div>
            <button type="button" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : c.id)}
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
                <div className="flex gap-1.5">
                  {(['now', 'next', 'done'] as Col[]).filter((x) => x !== c.column).map((x) => <Btn key={x} disabled={busy !== null} onClick={() => void move(c, x)}>{busy === c.id ? 'Moving…' : `Move to ${NAMES[x]}`}</Btn>)}
                </div>
              </div>
            ) : null}
          </article>
        );
      })}
      {col === 'done' && moreDone > 0 ? <p className="m-0 text-[12px] text-muted">and {moreDone} more, <a href="/roadmap" className="text-accent">on the full hub</a></p> : null}
      {col === 'now' && cols.next.length ? (
        <>
          <h2 className="m-0 mt-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">Next</h2>
          {cols.next.slice(0, 3).map((c) => (
            <div key={c.id} className="grid gap-0.5 rounded-2xl border border-line bg-panel px-3 py-2 text-[13px]">
              <span className="flex justify-between text-[11.5px] text-muted"><span>{c.owner ? cap(c.owner) : 'Unclaimed'}</span><span>{brainOf(c.note) ?? ''}</span></span>
              <b>{c.title}</b>
            </div>
          ))}
        </>
      ) : null}
      {cols.later.length ? <p className="m-0 text-[12px] text-muted">{cols.later.length} in Later, <a href="/roadmap" className="text-accent">on the full hub</a></p> : null}
    </div>
  );
}

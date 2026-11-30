'use client';

// «⛔ n for you» in the header (lib/for-you.ts): what waits on the person signed in, in one list.
// Hidden when nothing waits. A decision jumps to its message in the hub; a card opens the roadmap
// (or the address in its note); an agent's wait just says what it needs. A decision can also be
// answered in place: Agree, or Object… with a one-line reason; it then leaves the list. Asks every 30 seconds,
// also in a hidden tab until it naps (app/nap.ts), so the «Waiting on you» sound can ring there.
import { useEffect, useRef, useState } from 'react';
import type { ForYouItem } from '../lib/for-you';
import { watchNap } from './nap';
import { DECISION_NOTE_MAX_LENGTH } from '../lib/shared';

type ApiFn = (path: string, options?: RequestInit) => Promise<Response>;
export const FOR_YOU_POLL_MS = 30_000;

/** How many items are new since the last poll (by their stable `key`). The first poll is what was already there: 0. */
export function newWaits(seen: ReadonlySet<string> | null, items: readonly ForYouItem[]): number {
  return seen ? items.filter((i) => !seen.has(i.key)).length : 0;
}

export function forYouLabel(n: number): string {
  return `⛔ ${n} for you`;
}

export type DecisionStance = 'agree' | 'object';
/** Records the caller's Agree or Object on a decision card: the same PUT as the card in the hub. */
export type VoteFn = (decisionId: string, stance: DecisionStance, note: string | null) => Promise<void>;

/** The reason for an Object, as one line, or null when there is none (the server requires one). */
export function objectReason(text: string): string | null {
  const line = text.replace(/\s+/g, ' ').trim();
  return line ? [...line].slice(0, DECISION_NOTE_MAX_LENGTH).join('') : null;
}

/** PUT /api/decisions/<id>. `api` throws on an error status, with the server's message. */
export function castVote(api: ApiFn): VoteFn {
  return async (decisionId, stance, note) => {
    await api(`/api/decisions/${encodeURIComponent(decisionId)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stance, note }),
    });
  };
}

/** The list without the item just answered, until the next poll confirms it. */
export function withoutItem(items: readonly ForYouItem[], key: string): ForYouItem[] {
  return items.filter((i) => i.key !== key);
}

// On a phone (below `sm`) every row and button is at least 44 px tall; on a desktop nothing changes.
const TAP = 'max-sm:min-h-11';
const VOTE_BTN = `cursor-pointer rounded-md border px-2 py-0.5 text-[12px] font-semibold disabled:opacity-50 ${TAP} max-sm:px-3 max-sm:text-sm`;

export function ForYouList({ items, onMessage, onVote, objecting: objectingAtStart = null }: {
  items: readonly ForYouItem[];
  onMessage: (room: string, id: number) => void;
  /** When given, each decision gets Agree and Object… buttons that answer it in place. */
  onVote?: VoteFn;
  /** The decision whose Object reason field is open at first (for tests). */
  objecting?: string | null;
}) {
  const [objecting, setObjecting] = useState<string | null>(objectingAtStart);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ key: string; text: string } | null>(null);
  const vote = async (item: ForYouItem, stance: DecisionStance, note: string | null) => {
    if (!onVote || !item.decision) return;
    setBusy(item.key);
    setFailed(null);
    try {
      await onVote(item.decision.id, stance, note);
      setObjecting(null);
      setReason('');
    } catch (e) {
      setFailed({ key: item.key, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <ol data-for-you-list="" className="m-0 flex list-none flex-col gap-1 p-0">
      {items.map((item) => {
        const icon = item.kind === 'decision' ? '🗳' : item.kind === 'card' ? '🗂' : item.kind === 'silent' ? '💤' : '⏳';
        // A wait that may be over (lib/for-you.ts, `stale`) says so, muted, as on the strip and Needs me.
        const line = <><span aria-hidden="true" className="mr-1.5">{icon}</span><span className={item.stale ? 'text-muted' : undefined}>{item.text}</span>{item.stale && <span data-stale="" className="ml-1.5 text-xs text-muted">· maybe stale</span>}</>;
        const cls = `block w-full rounded-md px-2 py-1.5 text-left text-sm text-fg hover:bg-[#2a2f3a] ${TAP}`;
        const votable = Boolean(onVote && item.kind === 'decision' && item.decision);
        const note = objecting === item.key ? objectReason(reason) : null;
        return (
          <li key={item.key} data-kind={item.kind}>
            {item.message
              ? <button type="button" className={`${cls} cursor-pointer border-0 bg-transparent`} onClick={() => onMessage(item.message!.room, item.message!.id)}>{line}</button>
              : item.href
                ? <a className={`${cls} no-underline`} href={item.href} target={item.href.startsWith('/roadmap') ? 'trialog-roadmap' : '_blank'} rel="noopener noreferrer">{line}</a>
                : <span className={`${cls} text-muted`}>{line}</span>}
            {votable && objecting !== item.key && (
              <div className="flex gap-2 px-2 pb-1.5 max-sm:gap-3">
                <button type="button" data-agree={item.decision!.id} disabled={busy === item.key}
                  className={`${VOTE_BTN} border-decision/60 bg-decision/10 text-decision max-sm:flex-1`}
                  onClick={() => { void vote(item, 'agree', null); }}>Agree</button>
                <button type="button" data-object={item.decision!.id} disabled={busy === item.key}
                  className={`${VOTE_BTN} border-line bg-transparent text-fg max-sm:flex-1`}
                  onClick={() => { setObjecting(item.key); setReason(''); setFailed(null); }}>Object…</button>
              </div>
            )}
            {votable && objecting === item.key && (
              <form data-object-form={item.decision!.id} className="flex gap-2 px-2 pb-1.5 max-sm:flex-col"
                onSubmit={(e) => { e.preventDefault(); if (note) void vote(item, 'object', note); }}>
                <input type="text" autoFocus aria-label="Why you object, in one line" placeholder="Why? One line" maxLength={DECISION_NOTE_MAX_LENGTH}
                  value={reason} onChange={(e) => setReason(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setObjecting(null); } }}
                  className={`min-w-0 flex-1 rounded-md border border-line bg-bg px-2 py-1 text-sm text-fg ${TAP} max-sm:text-base`} />
                <div className="flex gap-2 max-sm:gap-3">
                  <button type="submit" disabled={!note || busy === item.key} className={`${VOTE_BTN} border-bad bg-[#2a1618] text-[#ff7b72] max-sm:flex-1`}>Object</button>
                  <button type="button" className={`${VOTE_BTN} border-line bg-transparent text-muted max-sm:flex-1`} onClick={() => setObjecting(null)}>Cancel</button>
                </div>
              </form>
            )}
            {failed?.key === item.key && <p role="alert" className="m-0 px-2 pb-1.5 text-[12px] text-[#ff7b72]">{failed.text}</p>}
          </li>
        );
      })}
    </ol>
  );
}

export function ForYouButton({ api, onMessage, onNew }: { api: ApiFn | null; onMessage: (room: string, id: number) => void; onNew?: () => void }) {
  const [items, setItems] = useState<ForYouItem[]>([]);
  const seen = useRef<Set<string> | null>(null);
  const heard = useRef(onNew);
  heard.current = onNew;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!api) return undefined;
    let gone = false;
    seen.current = null;
    const load = () => api('/api/for-you').then((r) => r.json()).then((d: { items?: ForYouItem[] }) => {
      if (gone || !Array.isArray(d.items)) return;
      if (newWaits(seen.current, d.items) > 0) heard.current?.();
      seen.current = new Set(d.items.map((i) => i.key));
      setItems(d.items);
    }, () => {});
    void load();
    // A hidden tab keeps asking until it naps, so the database can still sleep at night.
    const nap = watchNap(document, () => {});
    const t = setInterval(() => { if (!nap.napping) void load(); }, FOR_YOU_POLL_MS);
    return () => { gone = true; clearInterval(t); nap.stop(); };
  }, [api]);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  if (!items.length) return null;
  return (
    // On a phone the box is static, so the list hangs from the header (app/page.tsx) at its full width.
    <div ref={box} className="relative flex-none max-sm:static">
      <button type="button" data-for-you="" aria-expanded={open} onClick={() => setOpen((v) => !v)} title="What waits on you: decisions, cards and agents' requests"
        className="cursor-pointer rounded-md border border-bad bg-[#2a1618] px-3 py-[5px] text-sm font-semibold text-[#ff7b72] hover:bg-[#3a1d20]">{forYouLabel(items.length)}</button>
      {open && (
        <div role="dialog" aria-label="What waits on you" className="absolute right-0 top-full z-40 mt-1 w-[26rem] max-w-[90vw] rounded-lg border border-line bg-panel p-2 shadow-2xl max-sm:inset-x-0 max-sm:mt-0 max-sm:max-h-[calc(100dvh_-_8rem_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom))] max-sm:w-auto max-sm:max-w-none max-sm:overflow-y-auto max-sm:rounded-none max-sm:border-x-0">
          <div className="px-2 pb-1 text-xs font-semibold text-muted">What waits on you, oldest first</div>
          <ForYouList items={items} onMessage={(room, id) => { setOpen(false); onMessage(room, id); }}
            onVote={api ? async (id, stance, note) => {
              await castVote(api)(id, stance, note);
              setItems((list) => withoutItem(list, `decision-${id}`));
            } : undefined} />
        </div>
      )}
    </div>
  );
}

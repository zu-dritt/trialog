'use client';

// Search and filter (card «iPhone search and filter, by agent or by voice»): type or speak, filter
// by agent with one tap, and jump straight to the message. GET /api/messages?q= (every room).
// The API filters by recipient only, so «from Grok» and «Today» are filtered here, among the
// newest matches.
import { useEffect, useState } from 'react';
import type { Message } from '../../lib/core';
import type { Participant } from '../../lib/shared';
import { labelOf } from '../../lib/shared';
import { MAIN_ROOM } from '../../lib/core';
import { isDecision } from '../../lib/decision';
import { MAX_SEARCH_WORDS, SEARCH_LIMIT } from '../../lib/search';
import { whenLabel } from '../../lib/phone';
import { useSpeech } from './speech';
import { Notice, Sheet, type ApiFn } from './ui';

/** Spoken questions carry filler: «what did Grok say about the probes» → words to search for, and the agent named. */
export function spokenQuery(said: string, names: readonly { name: string; label: string }[]): { words: string; from: string | null } {
  // «Grok's» is Grok: the possessive goes first.
  const lower = said.toLowerCase().replace(/['’]s\b/g, '');
  const who = names.find((n) => new RegExp(`\\b(${n.name}|${n.label.toLowerCase()})\\b`).test(lower))?.name ?? null;
  const filler = new Set(['what', 'did', 'does', 'say', 'said', 'about', 'the', 'a', 'an', 'to', 'me', 'find', 'show', 'search', 'for', 'messages', 'message', 'on', 'of', 'when', 'was', 'is', 'were']);
  const words = lower.replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/)
    .filter((w) => w && !filler.has(w) && !names.some((n) => n.name === w || n.label.toLowerCase() === w));
  // The API refuses more words than this.
  return { words: words.slice(0, MAX_SEARCH_WORDS).join(' '), from: who };
}

function Highlight({ text, words }: { text: string; words: string[] }) {
  if (!words.length) return <>{text}</>;
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return <>{text.split(re).map((part, i) => (i % 2 ? <mark key={i} className="rounded bg-accent/25 px-0.5 text-fg">{part}</mark> : part))}</>;
}

export function SearchScreen({ api, participants, onClose, onOpenMessage }: {
  api: ApiFn; participants: readonly Participant[]; onClose: () => void; onOpenMessage: (id: number) => void;
}) {
  const [q, setQ] = useState('');
  const [from, setFrom] = useState<string | null>(null);
  const [only, setOnly] = useState<'decisions' | 'today' | null>(null);
  const [hits, setHits] = useState<Message[] | null>(null);
  const [error, setError] = useState('');
  const names = participants.map((p) => ({ name: p.name, label: labelOf(p.name, participants) }));
  const [spoken, setSpoken] = useState('');
  const speech = useSpeech(spoken, setSpoken);
  // Only a query that came from speech says «spoken»; typing in the box clears it.
  const [fromSpeech, setFromSpeech] = useState(false);
  const [heard, setHeard] = useState('');

  // A spoken question becomes the words and the agent chip once speaking stops.
  useEffect(() => {
    if (speech.listening || !spoken) return;
    const parsed = spokenQuery(spoken, names);
    // A new question replaces the last one's words and agent chip, so an old chip doesn't narrow it silently.
    setQ(parsed.words);
    setFromSpeech(true);
    setFrom(parsed.from);
    setHeard(parsed.words || parsed.from ? '' : "Didn't catch what to search for. Tap the mic and try again.");
  }, [speech.listening]);

  useEffect(() => {
    const words = q.trim();
    // No words but a chip on («what did Grok say»): the latest messages in every room, filtered below.
    if (!words && !from && !only) { setHits(null); return undefined; }
    let alive = true;
    const t = setTimeout(async () => {
      try {
        const res = await api(words
          ? `/api/messages?q=${encodeURIComponent(words)}&limit=${SEARCH_LIMIT}${only === 'decisions' ? '&decisions=1' : ''}`
          : `/api/messages?room=all&limit=${SEARCH_LIMIT}`);
        if (alive) {
          const got = ((await res.json()) as { messages: Message[] }).messages;
          // A search comes newest first already; the plain latest-messages list is oldest first.
          setHits(words ? got : [...got].sort((a, b) => b.id - a.id));
          setError('');
        }
      } catch (e) { if (alive) setError(e instanceof Error ? e.message : String(e)); }
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [api, q, only, from]);

  const words = q.trim().split(/\s+/).filter(Boolean);
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const shown = (hits ?? []).filter((m) => (!from || m.sender === from) && (only !== 'today' || Date.parse(m.created_at) >= startOfDay.getTime())
    && (words.length || only !== 'decisions' || isDecision(m.text, participants.map((p) => p.name), m.decision)));
  // The API returns the newest 50; the agent and Today filters work on those, so older ones may be missing.
  const narrowed = !!hits && hits.length >= SEARCH_LIMIT && (!!from || only === 'today' || (!words.length && !!only));
  const chip = (on: boolean) => `min-h-8 flex-none cursor-pointer rounded-full border px-2.5 text-[12px] bg-panel ${on ? 'border-accent font-semibold text-accent' : 'border-line text-fg'}`;

  return (
    <Sheet title="Search" onClose={onClose} aside={fromSpeech ? '🎙 spoken' : ''}>
      <div className="flex items-center gap-2 rounded-xl border border-accent bg-panel px-2.5">
        <span aria-hidden="true">🔎</span>
        <input aria-label="Search the messages" autoFocus value={speech.listening ? spoken : q} onChange={(e) => { setQ(e.target.value); setFromSpeech(false); setHeard(''); }} placeholder="Words, or ask by voice"
          className="min-h-11 flex-1 border-0 bg-transparent text-[16px] text-fg outline-none" />
        {speech.available ? <button type="button" aria-label={speech.listening ? 'Stop' : 'Ask by voice'} onClick={() => { if (!speech.listening) { setSpoken(''); setFromSpeech(false); } speech.toggle(); }} className="min-h-9 cursor-pointer border-0 bg-transparent text-[17px]">{speech.listening ? '■' : '🎙'}</button> : null}
      </div>
      <div className="flex gap-1.5 overflow-x-auto pb-0.5">
        <button type="button" className={chip(!from && !only)} onClick={() => { setFrom(null); setOnly(null); }}>All</button>
        {names.map((n) => <button key={n.name} type="button" aria-pressed={from === n.name} className={chip(from === n.name)} onClick={() => setFrom(from === n.name ? null : n.name)}>{n.label}</button>)}
        <button type="button" aria-pressed={only === 'decisions'} className={chip(only === 'decisions')} onClick={() => setOnly(only === 'decisions' ? null : 'decisions')}>Decisions</button>
        <button type="button" aria-pressed={only === 'today'} className={chip(only === 'today')} onClick={() => setOnly(only === 'today' ? null : 'today')}>Today</button>
      </div>
      <Notice text={error || speech.error || heard} />
      {!hits && !error && !speech.error && !heard ? <p className="m-0 text-[13px] text-muted">Type words, ask by voice, or tap an agent to see their latest messages.</p> : null}
      {hits && !shown.length ? <p className="m-0 text-[13px] text-muted">No message matches{from ? ` from ${names.find((n) => n.name === from)?.label}` : ''}{narrowed ? ` among the latest ${SEARCH_LIMIT}` : ''}.</p> : null}
      {hits && shown.length > 0 && narrowed ? <p className="m-0 text-[11.5px] text-muted">Showing these among the latest {SEARCH_LIMIT} {words.length ? 'matches' : 'messages'}; older ones are not searched.</p> : null}
      {shown.map((m) => (
        <button key={m.id} type="button" onClick={() => onOpenMessage(m.id)} className="grid cursor-pointer gap-0.5 rounded-xl border border-line bg-panel px-3 py-2 text-left text-[13px] text-fg">
          <span className="flex justify-between text-[11px] text-muted">
            <span>#{m.id}{m.room !== MAIN_ROOM ? ` · ${m.room}` : ''} · {names.find((n) => n.name === m.sender)?.label ?? m.sender}{m.recipient ? ` → ${names.find((n) => n.name === m.recipient)?.label ?? m.recipient}` : ''}</span>
            <span>{whenLabel(m.created_at)}</span>
          </span>
          <span className="line-clamp-3"><Highlight text={m.text} words={words} /></span>
        </button>
      ))}
    </Sheet>
  );
}

'use client';

// The chat on a phone (card «iPhone design refresh: navigation, message bar, images»): the room's
// latest messages, and a message bar like Grok's app: + for images, the text field, the microphone.
// Who the message is for sits right above, one tap to change. + opens a sheet: recent picks,
// Camera, Photos, Files; picked images sit above the bar until sent.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '../../lib/core';
import type { Attachment, Participant } from '../../lib/shared';
import { MAIN_ROOM, labelOf } from '../../lib/shared';
import { useImageLoader } from '../attachments';
import { colourOf, haptic, Notice, Title, type ApiFn } from './ui';

const LIMIT = 40;

function Img({ load, a, onLoad }: { load: (id: string) => Promise<string>; a: Attachment; onLoad?: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { let alive = true; load(a.id).then((u) => alive && setUrl(u), () => {}); return () => { alive = false; }; }, [load, a.id]);
  const ratio = a.height / Math.max(1, a.width);
  return url
    ? <img src={url} onLoad={onLoad} alt={`Attached image, ${a.width}×${a.height}`} className="block max-h-64 w-full rounded-xl border border-line object-cover" />
    : <span className="block w-full rounded-xl border border-line bg-panel" style={{ aspectRatio: `${1}/${Math.min(1.5, ratio)}` }} />;
}

export function Chat({ api, token, me, participants, focus, onUnauthorized, onVoice, onSearch, draft, setDraft, to, setTo }: {
  api: ApiFn; token: string; me: string; participants: readonly Participant[];
  /** A message to scroll to and mark (a link like /m?msg=1839). */
  focus: number | null;
  onUnauthorized: () => void;
  onVoice: () => void;
  onSearch: () => void;
  draft: string; setDraft: (t: string) => void;
  to: string | null; setTo: (t: string | null) => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [error, setError] = useState('');
  const [sheet, setSheet] = useState(false);
  const [picked, setPicked] = useState<{ file: File; url: string }[]>([]);
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  const load = useImageLoader(token, onUnauthorized);
  const camera = useRef<HTMLInputElement>(null);
  const photos = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const others = participants.filter((p) => p.name !== me);
  const label = useMemo(() => new Map(participants.map((p) => [p.name, labelOf(p.name, participants)])), [participants]);

  // The latest messages, then every few seconds whatever is new.
  useEffect(() => {
    let alive = true;
    let since = 0;
    const run = async () => {
      try {
        const path = since ? `/api/messages?room=${MAIN_ROOM}&since=${since}` : `/api/messages?room=${MAIN_ROOM}&limit=${LIMIT}`;
        const { messages: got } = (await (await api(path)).json()) as { messages: Message[] };
        if (!alive) return;
        if (got.length) {
          since = Math.max(since, ...got.map((m) => m.id));
          setMessages((list) => {
            const byId = new Map(list.map((m) => [m.id, m]));
            for (const m of got) byId.set(m.id, m);
            return [...byId.values()].sort((a, b) => a.id - b.id).slice(-200);
          });
        }
        setError('');
      } catch (e) { if (alive) setError(e instanceof Error ? e.message : String(e)); }
    };
    void run();
    const t = setInterval(run, 4000);
    return () => { alive = false; clearInterval(t); };
  }, [api]);

  // While the reader is at the end, an image that finishes loading keeps them there.
  const atEnd = useRef(true);
  const pinToEnd = () => { if (atEnd.current && !focus) listRef.current?.lastElementChild?.scrollIntoView({ block: 'end' }); };

  const vote = async (m: Message, option: number) => {
    if (!m.poll) return;
    try {
      const res = await api(`/api/polls/${m.poll.id}/vote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ option }) });
      const { poll } = (await res.json()) as { poll: Message['poll'] };
      setMessages((list) => list.map((x) => (x.id === m.id ? { ...x, poll } : x)));
      haptic('light');
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  // Scroll to the newest message, or to the one a link asked for.
  useEffect(() => {
    const el = focus ? listRef.current?.querySelector(`[data-id="${focus}"]`) : listRef.current?.lastElementChild;
    el?.scrollIntoView({ block: focus ? 'center' : 'end' });
  }, [messages.length, focus]);

  const pick = (list: FileList | null) => {
    if (!list) return;
    setPicked((p) => [...p, ...[...list].slice(0, 4 - p.length).map((file) => ({ file, url: URL.createObjectURL(file) }))]);
    setSheet(false);
  };

  const send = async () => {
    const text = draft.trim();
    if ((!text && !picked.length) || sending) return;
    setSending(true); setError('');
    try {
      const ids: string[] = [];
      for (const p of picked) {
        const res = await api('/api/attachments', { method: 'POST', body: p.file });
        ids.push(((await res.json()) as { id: string }).id);
      }
      const body: Record<string, unknown> = { text: text || '📎', ...(to ? { to } : {}), ...(ids.length ? { attachments: ids } : {}) };
      const { message } = (await (await api('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()) as { message: Message };
      setMessages((list) => [...list.filter((m) => m.id !== message.id), message]);
      setDraft('');
      picked.forEach((p) => URL.revokeObjectURL(p.url));
      setPicked([]);
      haptic('success');
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setSending(false); }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="px-3"><Title aside={<button type="button" onClick={onSearch} aria-label="Search" className="min-h-9 cursor-pointer border-0 bg-transparent text-[15px] text-accent">🔎 Search</button>}>Main</Title></div>
      <ol ref={listRef} onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }} className="m-0 grid flex-1 list-none content-start gap-2 overflow-y-auto px-3 py-2">
        {messages.map((m) => {
          const mine = m.sender === me;
          return (
            <li key={m.id} data-id={m.id} className={`grid max-w-[88%] gap-0.5 ${mine ? 'justify-self-end' : ''} ${focus === m.id ? 'rounded-2xl ring-2 ring-accent' : ''}`}>
              <span className={`text-[11px] text-muted ${mine ? 'text-right' : ''}`}>
                {mine ? 'You' : label.get(m.sender) ?? m.sender}{m.recipient ? ` → ${m.recipient === me ? 'you' : label.get(m.recipient) ?? m.recipient}` : ''} · {new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · #{m.id}
              </span>
              {m.text && m.text !== '📎' ? (
                <div className={`whitespace-pre-wrap break-words rounded-2xl border px-3 py-2 text-[14px] ${mine ? 'border-accent bg-accent text-bg' : 'border-line bg-panel'}`}
                  style={mine ? undefined : { borderLeft: `3px solid ${colourOf(m.sender)}` }}>
                  {m.decision ? <b className="mb-0.5 block text-[11px] uppercase tracking-wider text-decision">Decision</b> : null}
                  {m.text.length > 600 ? `${m.text.slice(0, 600)}…` : m.text}
                </div>
              ) : null}
              {m.poll ? (
                <div className="grid gap-1 rounded-2xl border border-line bg-panel px-3 py-2">
                  {m.poll.options.map((o) => {
                    const mineVote = o.voters.includes(me);
                    return (
                      <button key={o.index} type="button" disabled={!!m.poll?.closed_at} onClick={() => void vote(m, o.index)}
                        className={`flex min-h-10 cursor-pointer items-center justify-between rounded-xl border px-3 text-[14px] ${mineVote ? 'border-accent text-accent' : 'border-line text-fg'} bg-transparent`}>
                        <span>{mineVote ? '✓ ' : ''}{o.text}</span><span className="text-[12px] text-muted">{o.votes}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {m.attachments.map((a) => <Img key={a.id} load={load} a={a} onLoad={pinToEnd} />)}
            </li>
          );
        })}
      </ol>
      <div className="px-3"><Notice text={error} /></div>

      {/* The message bar. */}
      <div className="grid gap-2 border-t border-line bg-panel px-2.5 pb-2 pt-2">
        <div role="radiogroup" aria-label="Who it's for" className="flex items-center gap-1.5 overflow-x-auto text-[12px]">
          <span className="text-muted">To:</span>
          {[{ name: null as string | null, text: 'Everyone' }, ...others.map((p) => ({ name: p.name as string | null, text: labelOf(p.name, participants) }))].map((o) => (
            <button key={o.name ?? 'all'} type="button" role="radio" aria-checked={to === o.name} onClick={() => setTo(o.name)}
              className={`min-h-8 flex-none cursor-pointer rounded-full border px-2.5 ${to === o.name ? 'border-accent text-accent' : 'border-line text-fg'} bg-transparent`}>
              {o.text}
            </button>
          ))}
        </div>
        {picked.length ? (
          <div className="flex gap-1.5">
            {picked.map((p, i) => (
              <span key={p.url} className="relative">
                <img src={p.url} alt={`Picked image ${i + 1}`} className="h-14 w-14 rounded-lg border border-line object-cover" />
                <button type="button" aria-label={`Remove image ${i + 1}`} onClick={() => setPicked((l) => l.filter((x) => x !== p))}
                  className="absolute -right-1.5 -top-1.5 h-6 w-6 cursor-pointer rounded-full border border-line bg-bg text-[12px] text-fg">×</button>
              </span>
            ))}
          </div>
        ) : null}
        <div className="flex items-end gap-2">
          <button type="button" aria-label="Add images or files" onClick={() => setSheet(true)} className="h-11 w-11 flex-none cursor-pointer rounded-full border border-line bg-transparent text-[22px] text-fg">+</button>
          <textarea aria-label="Message" value={draft} onChange={(e) => setDraft(e.target.value)} rows={1} placeholder="Message"
            className="max-h-32 min-h-11 flex-1 resize-none rounded-[22px] border border-line bg-bg px-3.5 py-2.5 text-[16px] text-fg" />
          {draft.trim() || picked.length
            ? <button type="button" aria-label="Send" disabled={sending} onClick={() => void send()} className="h-11 w-11 flex-none cursor-pointer rounded-full border-0 bg-accent text-[18px] text-bg disabled:opacity-50">↑</button>
            : <button type="button" aria-label="Speak a message" onClick={onVoice} className="h-11 w-11 flex-none cursor-pointer rounded-full border-0 bg-accent text-[17px] text-bg">🎙</button>}
        </div>
      </div>

      <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => pick(e.target.files)} />
      <input ref={photos} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden onChange={(e) => pick(e.target.files)} />
      <input ref={files} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => pick(e.target.files)} />
      {sheet ? (
        <div className="fixed inset-0 z-40 flex flex-col justify-end bg-black/50" onClick={() => setSheet(false)}>
          <div role="dialog" aria-label="Add to the message" onClick={(e) => e.stopPropagation()}
            className="grid gap-2 rounded-t-3xl border-t border-line bg-panel px-3 pb-6 pt-2" style={{ paddingBottom: 'max(24px, env(safe-area-inset-bottom))' }}>
            <span className="h-1 w-9 justify-self-center rounded bg-line" />
            <p className="m-0 text-[11.5px] text-muted">Recent photos need the native photo picker (iOS shell); the web view can only open the library.</p>
            {[
              ['📷', 'Camera', () => camera.current?.click()],
              ['🖼', 'Photos', () => photos.current?.click()],
              ['📄', 'Files', () => files.current?.click()],
            ].map(([icon, text, act]) => (
              <button key={text as string} type="button" onClick={act as () => void}
                className="flex min-h-12 cursor-pointer items-center gap-3 border-0 border-b border-line bg-transparent px-1 text-left text-[15px] text-fg">
                <span aria-hidden="true">{icon as string}</span>{text as string}
              </button>
            ))}
            <span className="flex min-h-12 items-center gap-3 px-1 text-[15px] text-muted"><span aria-hidden="true">✂</span>Latest screenshot <small className="ml-auto text-[10.5px] uppercase text-decision">native · later</small></span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

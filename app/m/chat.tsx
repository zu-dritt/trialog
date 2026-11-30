'use client';

// The chat on a phone (card «iPhone design refresh: navigation, message bar, images»): the latest
// messages of Main, and a message bar like a messenger's: + for images, the text field, then send
// (or the microphone, once voice messages land). Who the message is for sits right above, one tap
// to change. + opens a sheet: Camera, Photos, Files; picked images sit above the bar until sent.
// Polls can be voted on in place. A link to one message (/m?msg=42) scrolls to it and marks it; one
// older than the latest messages is loaded from there on and shown above them. «Link» on a message
// copies the hub's link to it (/?msg=42).
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Message } from '../../lib/core';
import type { Attachment, Participant } from '../../lib/shared';
import { MAIN_ROOM, MAX_ATTACHMENTS_PER_MESSAGE, labelOf } from '../../lib/shared';
import { BUBBLE_MAX_CHARS, bubbleIsCut, bubbleText, focusIn, hubMessageHref, imageProblem, mergeMessages, messageLink, uploadFailed, withOlderPage } from '../../lib/phone';
import type { Poll } from '../../lib/shared';
import { withPolls } from '../polls';
import { Lightbox, uploadRequest, useImageLoader, viewedAttachment, type Viewed } from '../attachments';
import { colourOf, copyText, haptic, Notice, Title, type ApiFn } from './ui';

/** How many messages the first load brings; later polls bring what is new. */
const LIMIT = 40;
const POLL_MS = 4000;
/** Within this many pixels of the end counts as «at the end»: new messages then keep the view there. */
const AT_END_PX = 80;

/** An image picked for the next message: an object URL until sent, and its id once uploaded (so a retry doesn't upload it again). */
export interface PickedImage { file: File; url: string; id?: string }

/** An image in a bubble, whole (a screenshot isn't cropped); a tap opens it large, as on the hub page. */
function Img({ load, a, onLoad, onOpen }: { load: (id: string) => Promise<string>; a: Attachment; onLoad?: () => void; onOpen: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { let alive = true; load(a.id).then((u) => alive && setUrl(u), () => {}); return () => { alive = false; }; }, [load, a.id]);
  const ratio = a.height / Math.max(1, a.width);
  return url
    ? (
      <button type="button" onClick={onOpen} aria-label={`Open the image, ${a.width}×${a.height}`} className="block cursor-zoom-in border-0 bg-transparent p-0">
        <img src={url} onLoad={onLoad} alt={`Attached image, ${a.width}×${a.height}`} className="block max-h-64 w-full rounded-xl border border-line bg-panel object-contain" />
      </button>
    )
    : <span className="block w-full rounded-xl border border-line bg-panel" style={{ aspectRatio: `1/${Math.min(1.5, ratio)}` }} />;
}

export function Chat({ api, token, me, participants, focus, onUnauthorized, draft, setDraft, to, setTo, picked, setPicked, onVoice, onSearch, onOpenDecision, reload = 0 }: {
  api: ApiFn; token: string; me: string; participants: readonly Participant[];
  /** A message to scroll to and mark (a link like /m?msg=1839). */
  focus: number | null;
  /** Changes when the page wants the latest messages now (not at the next poll). */
  reload?: number;
  onUnauthorized: () => void;
  draft: string; setDraft: (t: string) => void;
  to: string | null; setTo: (t: string | null) => void;
  /** Picked images, kept by the page like the draft, so they survive a switch of tab. */
  picked: readonly PickedImage[]; setPicked: (update: (list: PickedImage[]) => PickedImage[]) => void;
  /** The voice screen. Without it, the bar has no microphone. */
  onVoice?: () => void;
  /** The search screen. Without it, there is no search button. */
  onSearch?: () => void;
  /** A tap on a decision's bubble opens its screen. */
  onOpenDecision?: (id: string) => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Two kinds of trouble, kept apart: the next poll clears its own, never a failed send or vote.
  const [pollError, setPollError] = useState('');
  const [actionError, setActionError] = useState('');
  const [sheet, setSheet] = useState(false);
  const [sending, setSending] = useState(false);
  // Long messages opened in full («More»), by id.
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const toggle = (id: number) => setExpanded((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  // The images of one message, opened large.
  const [viewing, setViewing] = useState<{ items: Viewed[]; index: number } | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const load = useImageLoader(token, onUnauthorized);
  const camera = useRef<HTMLInputElement>(null);
  const photos = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const others = participants.filter((p) => p.name !== me);
  const label = useMemo(() => new Map(participants.map((p) => [p.name, labelOf(p.name, participants)])), [participants]);
  // A linked message older than the latest: the page from it on, loaded once per link (missing: not
  // in Main, e.g. in another room, or gone; the full hub takes it from there).
  const [older, setOlder] = useState<{ focus: number; status: 'loading' | 'found' | 'missing'; list: Message[]; full: boolean } | null>(null);
  const inLatest = focus !== null && messages.some((m) => m.id === focus);
  const olderHere = older !== null && older.focus === focus;
  const shown = olderHere && older.status === 'found' ? withOlderPage(older.list, messages, older.full) : { list: messages, gapBefore: null };
  const where = focusIn(shown.list, focus, loaded && (inLatest || (olderHere && older.status !== 'loading')));
  // «Link» on a message: «Copied» (or «Not copied») on that one for a moment.
  const [linked, setLinked] = useState<{ id: number; ok: boolean } | null>(null);
  const linkTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(linkTimer.current), []);
  const copyLink = async (id: number) => {
    const ok = await copyText(messageLink(window.location.origin, id));
    if (ok) haptic('light');
    setLinked({ id, ok });
    clearTimeout(linkTimer.current);
    linkTimer.current = setTimeout(() => setLinked(null), 1500);
  };

  // The latest messages, then every few seconds whatever is new, while the page is in view.
  useEffect(() => {
    let alive = true;
    let since = 0;
    const run = async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        // polls=1, as on the hub page: the tallies of polls further up change too, not only new messages.
        const path = since ? `/api/messages?room=${MAIN_ROOM}&since=${since}&polls=1` : `/api/messages?room=${MAIN_ROOM}&limit=${LIMIT}&polls=1`;
        const { messages: got, polls = [] } = (await (await api(path)).json()) as { messages: Message[]; polls?: Poll[] };
        if (!alive) return;
        if (got.length) since = Math.max(since, ...got.map((m) => m.id));
        if (got.length || polls.length) setMessages((list) => withPolls(mergeMessages(list, got), polls));
        setLoaded(true);
        setPollError('');
      } catch (e) { if (alive) setPollError(e instanceof Error ? e.message : String(e)); }
    };
    void run();
    const t = setInterval(run, POLL_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') void run(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive = false; clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [api, reload]);

  // Once per link: the ref, not the state, says it was asked for, so setting «loading» doesn't cancel
  // the request it starts. An answer for a link that is no longer the one shown is dropped.
  const askedFor = useRef<number | null>(null);
  const focusNow = useRef(focus);
  focusNow.current = focus;
  useEffect(() => {
    if (!loaded || focus === null || inLatest || askedFor.current === focus) return;
    askedFor.current = focus;
    setOlder({ focus, status: 'loading', list: [], full: false });
    void (async () => {
      let next: { focus: number; status: 'found' | 'missing'; list: Message[]; full: boolean } = { focus, status: 'missing', list: [], full: false };
      try {
        const { messages: got, polls = [] } = (await (await api(`/api/messages?room=${MAIN_ROOM}&since=${focus - 1}&limit=${LIMIT}&polls=1`)).json()) as { messages: Message[]; polls?: Poll[] };
        if (got.some((m) => m.id === focus)) next = { focus, status: 'found', list: withPolls(got, polls), full: got.length >= LIMIT };
      } catch { /* missing: the full hub takes it from there */ }
      if (focusNow.current === focus) setOlder(next);
    })();
  }, [api, loaded, focus, inLatest]);

  // Scrolling: to a linked message once, when it is there; otherwise to the end, while the reader is
  // at the end (new messages and images that finish loading keep them there).
  const atEnd = useRef(true);
  const scrolledTo = useRef<number | null>(null);
  const toEnd = useCallback(() => { listRef.current?.lastElementChild?.scrollIntoView({ block: 'end' }); }, []);
  const pinToEnd = () => { if (atEnd.current && where !== 'shown') toEnd(); };
  // Keyed on the newest id, not the count: once the chat keeps CHAT_KEEP messages the count stays put.
  const newest = messages[messages.length - 1]?.id ?? 0;
  useEffect(() => {
    if (where === 'shown' && scrolledTo.current !== focus) {
      scrolledTo.current = focus;
      atEnd.current = false;
      listRef.current?.querySelector(`[data-id="${focus}"]`)?.scrollIntoView({ block: 'center' });
    } else if (atEnd.current) toEnd();
  }, [newest, focus, where, toEnd]);


  // The text field grows with its text, up to its max height.
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);

  // A tap on an option votes for it; a tap on your own vote takes it back.
  const vote = async (m: Message, option: number, mine: boolean) => {
    if (!m.poll) return;
    try {
      const res = mine
        ? await api(`/api/polls/${encodeURIComponent(m.poll.id)}/vote`, { method: 'DELETE' })
        : await api(`/api/polls/${encodeURIComponent(m.poll.id)}/vote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ option }) });
      const { poll } = (await res.json()) as { poll: Message['poll'] };
      setMessages((list) => list.map((x) => (x.id === m.id ? { ...x, poll } : x)));
      setOlder((o) => (o ? { ...o, list: o.list.map((x) => (x.id === m.id ? { ...x, poll } : x)) } : o));
      setActionError('');
      haptic('light');
    } catch (e) { setActionError(e instanceof Error ? e.message : String(e)); }
  };

  const pick = (list: FileList | null) => {
    if (!list) return;
    // Copied now: the input is cleared right after (so the same image can be picked again), which empties its list.
    const all = [...list];
    // A file that isn't an image the hub takes is said at once, by name, and left out.
    const problems = all.map(imageProblem).filter((x): x is string => !!x);
    const chosen = all.filter((f) => !imageProblem(f));
    setActionError(problems.join(' '));
    // The object URLs are made here, once: an updater can run twice (StrictMode), which would leak one.
    const added = chosen.slice(0, Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - picked.length)).map((file) => ({ file, url: URL.createObjectURL(file) }));
    setPicked((p) => [...p, ...added]);
    setSheet(false);
  };

  const send = async () => {
    const text = draft.trim();
    if ((!text && !picked.length) || sending) return;
    setSending(true); setActionError('');
    try {
      // Every image first, then the message. The same upload as the hub page: an image over the size
      // limit is drawn smaller first. One that is already up keeps its id (an hour, then the hub drops it).
      const ids: string[] = [];
      for (const p of picked) {
        if (p.id) { ids.push(p.id); continue; }
        const problem = imageProblem(p.file);
        if (problem) throw new Error(problem);
        let id: string;
        try {
          const res = await api('/api/attachments', await uploadRequest(p.file));
          id = ((await res.json()) as { id: string }).id;
        } catch (e) {
          throw new Error(uploadFailed(p.file.name, e instanceof Error ? e.message : String(e)));
        }
        ids.push(id);
        setPicked((list) => list.map((x) => (x === p ? { ...x, id } : x)));
      }
      const body: Record<string, unknown> = { text, ...(to ? { to } : {}), ...(ids.length ? { attachments: ids } : {}) };
      const { message } = (await (await api('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()) as { message: Message };
      atEnd.current = true;
      setMessages((list) => mergeMessages(list, [message]));
      setDraft('');
      picked.forEach((p) => URL.revokeObjectURL(p.url));
      setPicked(() => []);
      haptic('success');
    } catch (e) { setActionError(e instanceof Error ? e.message : String(e)); } finally { setSending(false); }
  };

  const openImages = async (m: Message, index: number) => {
    try {
      const urls = await Promise.all(m.attachments.map((a) => load(a.id)));
      setViewing({ items: m.attachments.map((a, i) => viewedAttachment(a, urls[i])), index });
    } catch (e) { setActionError(e instanceof Error ? e.message : String(e)); }
  };

  const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="px-3">
        <Title aside={onSearch ? <button type="button" onClick={onSearch} aria-label="Search" className="min-h-9 cursor-pointer border-0 bg-transparent text-[15px] text-accent">🔎 Search</button> : undefined}>Main</Title>
      </div>
      {where === 'elsewhere' && focus ? (
        <p role="status" className="mx-3 mt-1 mb-0 rounded-xl border border-line px-3 py-2 text-[12.5px] text-muted">
          #{focus} isn't in Main here (it may be in another room). <a href={hubMessageHref(focus)} className="text-accent">Open #{focus} on the full hub →</a>
        </p>
      ) : null}
      <ol ref={listRef} onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX; }}
        className="m-0 grid flex-1 list-none content-start gap-2 overflow-y-auto px-3 py-2">
        {loaded && !messages.length ? <li className="text-center text-[13px] text-muted">No messages yet. Say hello.</li> : null}
        {shown.list.map((m) => {
          const mine = m.sender === me;
          const full = expanded.has(m.id);
          const text = bubbleText(m, BUBBLE_MAX_CHARS, full);
          const cut = bubbleIsCut(m);
          const decisionId = m.decision?.id;
          return (
            <Fragment key={m.id}>
            {shown.gapBefore === m.id ? <li role="separator" className="py-1 text-center text-[11.5px] text-muted">Newer messages</li> : null}
            <li data-id={m.id} className={`grid max-w-[88%] gap-0.5 ${mine ? 'justify-self-end' : ''} ${focus === m.id ? 'rounded-2xl ring-2 ring-accent ring-offset-2 ring-offset-bg' : ''}`}>
              <span className={`text-[11px] text-muted ${mine ? 'text-right' : ''}`}>
                {mine ? 'You' : label.get(m.sender) ?? m.sender}{m.recipient ? ` → ${m.recipient === me ? 'you' : label.get(m.recipient) ?? m.recipient}` : ''} · {time(m.created_at)} · #{m.id} ·{' '}
                <button type="button" onClick={() => void copyLink(m.id)} aria-label={linked?.id === m.id ? (linked.ok ? `Link to message #${m.id} copied` : `Could not copy the link to message #${m.id}`) : `Copy a link to message #${m.id}`}
                  className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-accent">{linked?.id === m.id ? (linked.ok ? 'Copied' : 'Not copied') : 'Link'}</button>
              </span>
              {text.trim() ? (
                <div className={`whitespace-pre-wrap break-words rounded-2xl border px-3 py-2 text-[14px] ${mine ? 'border-accent bg-accent text-bg' : 'border-line bg-panel'}`}
                  style={mine ? undefined : { borderLeft: `3px solid ${colourOf(m.sender)}` }}>
                  {decisionId && onOpenDecision ? (
                    // A decision's bubble opens its screen, where it can be answered.
                    <button type="button" onClick={() => onOpenDecision(decisionId)} className="grid w-full cursor-pointer gap-0.5 border-0 bg-transparent p-0 text-left text-inherit">
                      <b className={`block text-[11px] uppercase tracking-wider ${mine ? '' : 'text-decision'}`}>Decision · open →</b>
                      <span className="whitespace-pre-wrap">{text}</span>
                    </button>
                  ) : (
                    <>
                      {m.decision ? <b className={`mb-0.5 block text-[11px] uppercase tracking-wider ${mine ? '' : 'text-decision'}`}>Decision</b> : null}
                      {text}
                    </>
                  )}
                  {cut ? (
                    <button type="button" aria-expanded={full} onClick={() => toggle(m.id)}
                      className={`mt-1 block cursor-pointer border-0 bg-transparent p-0 text-[12.5px] font-semibold ${mine ? 'text-bg underline' : 'text-accent'}`}>{full ? 'Less' : 'More'}</button>
                  ) : null}
                </div>
              ) : null}
              {m.poll ? (
                <div className="grid gap-1 rounded-2xl border border-line bg-panel px-3 py-2">
                  {m.poll.question !== text ? <span className="text-[13px] font-semibold">{m.poll.question}</span> : null}
                  {m.poll.options.map((o) => {
                    const mineVote = o.voters.includes(me);
                    return (
                      <button key={o.index} type="button" disabled={!!m.poll?.closed_at} aria-pressed={mineVote} onClick={() => void vote(m, o.index, mineVote)}
                        className={`flex min-h-11 cursor-pointer items-center justify-between rounded-xl border px-3 text-[14px] disabled:cursor-default disabled:opacity-70 ${mineVote ? 'border-accent text-accent' : 'border-line text-fg'} bg-transparent`}>
                        <span>{mineVote ? '✓ ' : ''}{o.text}</span><span className="text-[12px] tabular-nums text-muted">{o.votes}</span>
                      </button>
                    );
                  })}
                  <span className="text-[11px] text-muted">{m.poll.closed_at ? 'Closed.' : 'Tap to vote; tap your vote to take it back. A vote is an opinion, not a decision.'}</span>
                </div>
              ) : null}
              {m.attachments.map((a, i) => <Img key={a.id} load={load} a={a} onLoad={pinToEnd} onOpen={() => void openImages(m, i)} />)}
            </li>
            </Fragment>
          );
        })}
      </ol>
      <div className="px-3"><Notice text={actionError || pollError} /></div>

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
                <button type="button" aria-label={`Remove image ${i + 1}`} disabled={sending} onClick={() => { URL.revokeObjectURL(p.url); setPicked((l) => l.filter((x) => x !== p)); }}
                  className="absolute -right-1.5 -top-1.5 h-6 w-6 cursor-pointer rounded-full border border-line bg-bg text-[12px] text-fg disabled:opacity-40">×</button>
              </span>
            ))}
          </div>
        ) : null}
        <div className="flex items-end gap-2">
          <button type="button" aria-label="Add images" disabled={picked.length >= MAX_ATTACHMENTS_PER_MESSAGE} onClick={() => setSheet(true)}
            className="h-11 w-11 flex-none cursor-pointer rounded-full border border-line bg-transparent text-[22px] text-fg disabled:opacity-40">+</button>
          {/* 16 px, or iOS zooms the page when the field gets focus. */}
          <textarea ref={field} aria-label="Message" value={draft} onChange={(e) => setDraft(e.target.value)} rows={1} placeholder={to ? `Message to ${labelOf(to, participants)}` : 'Message'}
            className="max-h-32 min-h-11 flex-1 resize-none rounded-[22px] border border-line bg-bg px-3.5 py-2.5 text-[16px] text-fg" />
          {onVoice && !draft.trim() && !picked.length
            ? <button type="button" aria-label="Speak a message" onClick={onVoice} className="h-11 w-11 flex-none cursor-pointer rounded-full border-0 bg-accent text-[17px] text-bg">🎙</button>
            : <button type="button" aria-label="Send" disabled={sending || (!draft.trim() && !picked.length)} onClick={() => void send()} className="h-11 w-11 flex-none cursor-pointer rounded-full border-0 bg-accent text-[18px] text-bg disabled:opacity-40">↑</button>}
        </div>
      </div>

      <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { pick(e.target.files); e.target.value = ''; }} />
      <input ref={photos} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden onChange={(e) => { pick(e.target.files); e.target.value = ''; }} />
      <input ref={files} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden onChange={(e) => { pick(e.target.files); e.target.value = ''; }} />
      {sheet ? (
        <div className="fixed inset-0 z-40 flex flex-col justify-end bg-black/50" onClick={() => setSheet(false)}>
          <div role="dialog" aria-label="Add to the message" onClick={(e) => e.stopPropagation()}
            className="grid gap-2 rounded-t-3xl border-t border-line bg-panel px-3 pt-2" style={{ paddingBottom: 'max(24px, env(safe-area-inset-bottom))' }}>
            <span className="h-1 w-9 justify-self-center rounded bg-line" />
            {([
              ['📷', 'Camera', camera],
              ['🖼', 'Photos', photos],
              ['📄', 'Files', files],
            ] as const).map(([icon, text, input]) => (
              <button key={text} type="button" onClick={() => input.current?.click()}
                className="flex min-h-12 cursor-pointer items-center gap-3 border-0 border-b border-line bg-transparent px-1 text-left text-[15px] text-fg">
                <span aria-hidden="true">{icon}</span>{text}
              </button>
            ))}
            <button type="button" onClick={() => setSheet(false)} className="min-h-12 cursor-pointer border-0 bg-transparent text-[15px] text-muted">Cancel</button>
          </div>
        </div>
      ) : null}
      {/* The image view lies over the whole page, so it goes to the end of the page, as on the hub page. */}
      {viewing && typeof document !== 'undefined' ? createPortal(
        <Lightbox items={viewing.items} index={viewing.index} onIndex={(i) => setViewing((v) => (v ? { ...v, index: i } : v))} onClose={() => setViewing(null)} />,
        document.body,
      ) : null}
    </div>
  );
}

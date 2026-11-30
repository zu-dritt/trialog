'use client';

// Voice messages, tidied (card «iPhone voice messages, tidied»): speak, check, send. The tidied
// version (POST /api/tidy, a small model) is what goes out; your own words stay one tap away, and
// «Send as spoken» sends them unchanged. Nothing is sent without a tap: tidying starts by itself
// when speaking stops (it is a small model and only reads), but sending always waits for you.
import { useEffect, useRef, useState } from 'react';
import type { Message } from '../../lib/core';
import { clock, tidyMarks, tidyOutcome } from '../../lib/phone';
import { useSpeech } from './speech';
import { Btn, Card, Notice, Sheet, haptic, usePoll, type ApiFn } from './ui';

export function VoiceScreen({ api, to, toLabel, hints, onClose, onSent, onLeave, start }: {
  api: ApiFn; to: string | null; toLabel: string; hints: readonly string[];
  onClose: () => void; onSent: (m: Message) => void;
  /** Called when the screen goes away without sending, with the words, so they return to the message bar. */
  onLeave: (text: string) => void;
  /** What was already typed in the message bar. */
  start: string;
}) {
  // `raw` is what was said and stays as it was; «Edit» changes `edit`, a copy of the tidied text.
  const [raw, setRaw] = useState(start);
  const [edit, setEdit] = useState('');
  const [tidied, setTidied] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [seconds, setSeconds] = useState(0);
  const rawRef = useRef(raw);
  rawRef.current = raw;
  const sent = useRef(false);
  const leaving = useRef('');
  leaving.current = editing ? edit : (tidied ?? raw);
  // Whether the mic was ever on here: only then does stopping start a tidy by itself.
  const spoke = useRef(false);
  const speech = useSpeech(raw, (t) => { setRaw(t); setTidied(null); setEditing(false); }, hints);
  const tidyInfo = usePoll<{ available: boolean }>(api, '/api/tidy', 600_000);

  useEffect(() => {
    if (!speech.listening) return undefined;
    spoke.current = true;
    setSeconds(0);
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [speech.listening]);

  // Closing without sending: the words go back to the message bar (also for the back gesture).
  // Also when it is empty: clearing the box here clears the bar.
  useEffect(() => () => { if (!sent.current && leaving.current !== start) onLeave(leaving.current); }, []);

  // The mic goes off before a tidy or a send, so words don't keep arriving after it.
  const stopListening = () => { if (speech.listening) speech.toggle(); };

  const tidy = async () => {
    stopListening();
    const text = raw;
    if (!text.trim()) return;
    setBusy('tidy'); setError('');
    try {
      const res = await api('/api/tidy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
      const out = ((await res.json()) as { text: string }).text;
      // An answer for older text (you spoke on meanwhile) is dropped.
      if (rawRef.current !== text) return;
      // Nothing came back: keep your words as they are, and say so.
      if (tidyOutcome(text, out) === 'empty') setError('Tidy sent nothing back, so your words stay as you said them.');
      else setTidied(out);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(''); }
  };

  // When speaking stops, tidy what was said.
  useEffect(() => {
    if (!speech.listening && raw.trim() && tidied === null && tidyInfo.data?.available && spoke.current) void tidy();
  }, [speech.listening]);

  const send = async (text: string) => {
    stopListening();
    setBusy('send'); setError('');
    try {
      const res = await api('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, ...(to ? { to } : {}) }) });
      sent.current = true;
      haptic('success');
      onSent(((await res.json()) as { message: Message }).message);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(''); }
  };

  const same = tidied !== null && tidyOutcome(raw, tidied) === 'same';
  const bars = [8, 14, 22, 30, 18, 26, 34, 20, 12, 24, 32, 16, 28, 10, 20, 30, 14, 22, 8, 18];
  return (
    <Sheet title={`To ${toLabel}`} onClose={onClose} aside={speech.listening ? clock(seconds) : ''}>
      <div aria-hidden="true" className="flex h-12 items-center justify-center gap-[3px]">
        {bars.map((h, i) => <i key={i} className={`block w-[3px] rounded bg-accent ${speech.listening ? 'animate-pulse' : 'opacity-40'}`} style={{ height: speech.listening ? h : 4 }} />)}
      </div>
      {speech.available
        ? <Btn primary onClick={speech.toggle}>{speech.listening ? '■ Stop' : '🎙 Start speaking'}</Btn>
        : <p className="m-0 text-[12.5px] text-muted">No speech recognition here: type what you would say, then tidy it.</p>}
      <Notice text={speech.error} />

      {tidied !== null && !editing ? (
        <div className="grid gap-2">
          <div className="flex justify-between text-[11px] font-semibold uppercase tracking-wider text-muted">
            <span>Tidied</span>
            <button type="button" aria-expanded={showRaw} onClick={() => setShowRaw((s) => !s)} className="cursor-pointer border-0 bg-transparent p-0 text-[11.5px] font-semibold normal-case text-accent">{showRaw ? 'Hide what I said' : 'Show what I said'}</button>
          </div>
          <div className="rounded-xl border border-accent bg-panel px-3 py-2 text-[14px]">
            {tidyMarks(raw, tidied).map((r, i) => r.changed ? <mark key={i} className="rounded bg-accent/25 px-0.5 text-fg">{r.text}</mark> : <span key={i}>{r.text}</span>)}
          </div>
          {showRaw ? <div className="rounded-xl border border-dashed border-line px-3 py-2 text-[13px] text-muted">{raw}</div> : null}
          <div className="flex gap-1.5">
            <Btn primary disabled={!!busy} onClick={() => void send(tidied)}>Send</Btn>
            <Btn onClick={() => { setEdit(tidied); setEditing(true); }}>Edit</Btn>
            {same ? null : <Btn disabled={!!busy} onClick={() => void send(raw)}>Send as spoken</Btn>}
          </div>
          <p className="m-0 text-[11.5px] text-muted">{same ? 'Nothing to tidy: this is what you said.' : 'Tidying fixes words and order, never the meaning. Highlights show what it made exact.'}</p>
        </div>
      ) : (
        <Card>
          <span className="text-[11.5px] text-muted">{speech.listening ? 'Listening…' : 'What you said'}</span>
          <textarea aria-label={editing ? 'Tidied text' : 'What you said'} value={editing ? edit : raw} readOnly={busy === 'tidy'}
            onChange={(e) => { if (editing) setEdit(e.target.value); else { setRaw(e.target.value); setTidied(null); } }} rows={5}
            className="resize-none rounded-xl border border-line bg-bg p-2 text-[16px] text-fg" />
          {editing ? (
            <div className="flex gap-1.5">
              <Btn primary disabled={!edit.trim() || !!busy} onClick={() => void send(edit)}>Send</Btn>
              <Btn disabled={!edit.trim()} onClick={() => { setTidied(edit); setEditing(false); }}>Done</Btn>
            </div>
          ) : (
            <div className="flex gap-1.5">
              {tidyInfo.data?.available ? <Btn primary disabled={!raw.trim() || !!busy} onClick={() => void tidy()}>{busy === 'tidy' ? 'Tidying…' : '✨ Tidy'}</Btn> : null}
              <Btn primary={!tidyInfo.data?.available} disabled={!raw.trim() || !!busy} onClick={() => void send(raw)}>Send</Btn>
            </div>
          )}
          {tidyInfo.data && !tidyInfo.data.available ? <p className="m-0 text-[11.5px] text-muted">Tidy is off on this hub (no model key), so this sends your words as they are.</p> : null}
        </Card>
      )}
      <Notice text={error} />
    </Sheet>
  );
}

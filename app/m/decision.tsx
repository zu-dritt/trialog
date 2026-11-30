'use client';

// A decision opened full screen (cards «Needs me» and «decisions and polls»): the question, how
// each participant stands, and your answer. Object asks for a reason, typed or spoken, so the agents
// know why. Creating a card stays with the agents. A banner says who it waits on, the same words and
// colours as the hub's card (app/decisions.tsx, lib/open-decisions.ts decisionWaiting).
import { useState } from 'react';
import { canRecordDecisionPosition, closedLine, decisionWaiting, type DecisionListing } from '../../lib/open-decisions';
import { AnswerPill, WAITING_TONE } from '../decisions';
import type { ForYouItem } from '../../lib/for-you';
import type { Participant } from '../../lib/shared';
import { labelOf } from '../../lib/shared';
import { castVote, objectReason } from '../for-you';
import { decisionText, settledBy, shortAgo, stillWaiting, type Answered } from '../../lib/phone';
import { useSpeech } from './speech';
import { Btn, Card, Notice, Section, Sheet, haptic, usePoll, type ApiFn } from './ui';

export function DecisionScreen({ api, me, participants, id, answered = [], onClose, onAnswered, onOpenMessage, onOpenDecision }: {
  api: ApiFn; me: string; participants: readonly Participant[]; id: string;
  onClose: () => void;
  /** What this answer settles on «Needs me» (lib/phone.ts, settledBy). */
  onAnswered: (settled: Answered[]) => void;
  /** What was answered on the phone already: left out of «Also open». */
  answered?: readonly Answered[];
  onOpenMessage: (id: number) => void;
  onOpenDecision: (id: string) => void;
}) {
  const list = usePoll<{ decisions: DecisionListing[] }>(api, '/api/decisions?room=all', 20_000);
  const forYou = usePoll<{ items: ForYouItem[] }>(api, '/api/for-you', 30_000);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [done, setDone] = useState<'agree' | 'object' | null>(null);
  const speech = useSpeech(reason, setReason);
  const listing = list.data?.decisions.find((d) => d.decision.id === id) ?? null;
  const d = listing?.decision;
  const items = forYou.data?.items ?? [];
  // «Also open» leaves out what was answered on the phone, until the hub lists it anew.
  const others = stillWaiting(items, answered).filter((i) => i.decision && i.decision.id !== id);
  const name = (participant: string) => (participant === me ? 'You' : labelOf(participant, participants));
  const waiting = d && listing ? decisionWaiting(d, listing.recipient, participants, me) : null;
  const stance = (participant: string) => d?.positions.find((p) => p.participant === participant);

  const send = async (stance: 'agree' | 'object') => {
    // A spoken reason ends with the tap; what was said so far is in the field.
    if (speech.listening) speech.toggle();
    setBusy(true); setFailed(''); setDone(null);
    try {
      await castVote(api)(id, stance, stance === 'object' ? objectReason(reason) : null);
      haptic(stance === 'agree' ? 'success' : 'warning');
      setDone(stance);
      // Also before /api/for-you has answered: the decision's own item is known from the card.
      const item = items.find((i) => i.decision?.id === id)
        ?? (d ? { kind: 'decision' as const, key: `decision-${id}`, text: '', href: null, since: d.created_at, decision: { id } } : null);
      if (item) onAnswered(settledBy(items, item, d?.creator ?? null));
      list.reload();
    } catch (e) { setFailed(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };

  return (
    <Sheet title={d ? `Decision #${d.message_id}` : 'Decision'} onClose={onClose} aside={d ? (d.closed_at ? `closed · ${d.close_outcome ?? 'done'}` : d.agreed_at ? 'agreed' : 'open') : ''}>
      {!d && list.data ? <p className="m-0 text-muted">This decision is gone or not for you.</p> : null}
      {d ? (
        <>
          {waiting && !d.closed_at ? (
            <p role="status" data-waiting={waiting.tone} className={`m-0 rounded-xl border px-3 py-2 text-[14px] font-semibold ${WAITING_TONE[waiting.tone]}`}>{waiting.banner}</p>
          ) : null}
          <Card tone={waiting?.tone === 'you' && !d.closed_at ? 'block' : undefined}>
            <span className="text-[11.5px] text-muted">from {labelOf(d.creator, participants)} · {shortAgo(Date.now() - Date.parse(d.created_at))} ago</span>
            <span className="text-[15px] font-semibold">{decisionText(d.prompt)}</span>
            {waiting ? <>
              <span className="text-[10.5px] font-semibold uppercase tracking-[.06em] text-muted">Needed</span>
              <ul className="m-0 grid list-none gap-1 p-0 text-[13.5px]">
                {waiting.needed.map((n) => {
                  const p = stance(n);
                  return <li key={n} data-needed={n} className="flex flex-wrap items-baseline gap-1.5"><b>{name(n)}</b><AnswerPill stance={p?.stance ?? null} />{p?.note ? <span className="text-muted">{p.note}</span> : null}</li>;
                })}
              </ul>
              {waiting.optional.length ? <>
                <span className="text-[10.5px] font-semibold uppercase tracking-[.06em] text-muted">May weigh in (not needed)</span>
                <ul className="m-0 grid list-none gap-0.5 p-0 text-[12.5px] text-muted opacity-80">
                  {waiting.optional.map((n) => {
                    const p = stance(n);
                    return <li key={n} data-optional={n} className="flex flex-wrap items-baseline gap-1.5"><span>{name(n)}</span>{p ? <><AnswerPill stance={p.stance} />{p.note ? <span>{p.note}</span> : null}</> : <span>can weigh in in the thread</span>}</li>;
                  })}
                </ul>
              </> : null}
              <span className="text-[11.5px] text-muted">{waiting.footer}</span>
            </> : null}
            {d.closed_at ? <span className="text-[12.5px] text-muted">{closedLine(d, participants)}</span> : null}
            <button type="button" onClick={() => onOpenMessage(d.message_id)} className="cursor-pointer justify-self-start border-0 bg-transparent p-0 text-[12.5px] text-accent">Open in the chat →</button>
          </Card>
          {done ? <p role="status" className="m-0 text-[13px] text-ok">{done === 'agree' ? 'You agreed.' : 'Your objection is recorded.'} The agents see it now.</p> : null}
          {/* On a card to someone else, only they can answer (the hub refuses the rest): no form. */}
          {d.closed_at || !listing || !canRecordDecisionPosition(me, listing.recipient, participants) ? null : <>
          <Card>
            <div className="flex justify-between text-[11.5px] text-muted"><span>Your objection</span>{speech.available ? <span>{speech.via === 'app' ? '🎙 on the phone' : '🎙 in the browser'}</span> : null}</div>
            <textarea aria-label="Why you object" value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder="Why, in a line. Typed or spoken."
              className="resize-none rounded-xl border border-line bg-bg p-2 text-[16px] text-fg" />
            {speech.available ? <Btn onClick={speech.toggle}>{speech.listening ? '■ Stop' : '🎙 Speak'}</Btn> : null}
            <Notice text={speech.error} />
          </Card>
          <div className="flex gap-1.5">
            <Btn primary={!!objectReason(reason)} disabled={busy || !objectReason(reason)} onClick={() => void send('object')}>Object with this</Btn>
            <Btn primary={!objectReason(reason)} disabled={busy} onClick={() => void send('agree')}>{objectReason(reason) ? 'Agree instead' : 'Agree'}</Btn>
          </div>
          </>}
          <Notice text={failed || list.error} />
        </>
      ) : null}
      {others.length ? <Section>Also open</Section> : null}
      {others.map((o) => <Card key={o.key} onClick={() => o.decision && onOpenDecision(o.decision.id)}><span>{o.text.replace(/^Agree or Object: /, '')}</span></Card>)}
    </Sheet>
  );
}

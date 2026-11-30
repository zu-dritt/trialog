'use client';

// A decision card. A banner on top says who it waits on (card rm_d36777da110d89b2): «Waiting on you
// only» (red), «Waiting on Grok — nothing for you yet» (amber) or «All in» (green). Then the
// question, the answers that are needed, and quieter, who may weigh in but isn't needed.
// Agree is optional-note; Object requires a note that says why. The human's Agree counts as their decision.
import { useState } from 'react';
import type { Message } from '../lib/core';
import type { DecisionCard, DecisionCloseOutcome, DecisionStance, Participant, Sender } from '../lib/shared';
import { DECISION_HINT, HUMAN_DECISION_HINT, DECISION_NOTE_MAX_LENGTH, DECISION_PROMPT_MAX_LENGTH, colorOf, labelOf } from '../lib/shared';
import { canCloseDecision, canRecordDecisionPosition, closedLine, decisionWaiting, type DecisionWaiting } from '../lib/open-decisions';
import { cardIsAgreed } from './pinned-bar';

const FIELD = 'rounded-md border border-line bg-panel px-2 py-1.5';
const ANSWER = 'cursor-pointer rounded-md border px-2.5 py-1 text-[13px] font-semibold disabled:opacity-50';

/** The banner's colour: red when it waits on you, amber when on others or all are in with an objection, green when all agree. Shared with the phone. */
export const WAITING_TONE: Record<DecisionWaiting['tone'], string> = {
  you: 'border-bad bg-bad/15 text-bad',
  others: 'border-decision bg-decision/10 text-decision',
  objected: 'border-decision bg-decision/10 text-decision',
  'all-in': 'border-ok bg-ok/10 text-ok',
};

/** «waiting», «Agree», «Object»: one answer as a small pill. */
export function AnswerPill({ stance }: { stance: 'agree' | 'object' | null }) {
  const tone = stance === 'agree' ? 'border-ok/60 text-ok' : stance === 'object' ? 'border-bad/60 text-bad' : 'border-decision/60 text-decision';
  return <span className={`rounded-full border px-1.5 text-[11.5px] font-semibold ${tone}`}>{stance === 'agree' ? 'Agree' : stance === 'object' ? 'Object' : 'waiting'}</span>;
}

/** Applies current decision cards to messages already on the page, by message id. */
export function withDecisions(messages: Message[], cards: DecisionCard[]): Message[] {
  if (!cards.length) return messages;
  const byMessage = new Map(cards.map((c) => [c.message_id, c]));
  return messages.map((m) => {
    const decision = byMessage.get(m.id);
    return decision ? { ...m, decision } : m;
  });
}

export function DecisionComposer({
  busy,
  error,
  onCancel,
  onCreate,
}: {
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onCreate: (prompt: string) => void;
}) {
  const [prompt, setPrompt] = useState('');
  const trimmed = prompt.trim();
  const canSubmit = trimmed.length > 0 && [...trimmed].length <= DECISION_PROMPT_MAX_LENGTH && !busy;
  return (
    <form
      id="decision-composer"
      className="mb-2 rounded-md border border-line bg-[#14171d] p-3"
      onSubmit={(e) => { e.preventDefault(); if (canSubmit) onCreate(trimmed); }}
    >
      <label className="block text-xs font-semibold uppercase tracking-[.06em] text-muted" htmlFor="decision-prompt">Decision</label>
      <textarea
        id="decision-prompt"
        className={`${FIELD} mt-1 w-full text-[15px] leading-[1.5]`}
        rows={2}
        maxLength={DECISION_PROMPT_MAX_LENGTH}
        placeholder="What should we agree on?"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        disabled={busy}
        autoFocus
      />
      <p className="mb-0 mt-2 text-xs text-muted">{DECISION_HINT}</p>
      {error && <p className="mb-0 mt-1 text-[13px] text-bad" role="alert">{error}</p>}
      <div className="mt-2 flex gap-2">
        <button type="submit" className="cursor-pointer rounded-md border border-line bg-panel px-2.5 py-1 text-[13px] font-semibold disabled:opacity-50" disabled={!canSubmit}>Ask</button>
        <button type="button" className="cursor-pointer rounded-md border border-transparent px-2.5 py-1 text-[13px] text-muted" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

/** Close a card as done or dropped, with an optional note. Shown only to those allowed to close it. */
function CloseDecision({ cardId, onClose }: { cardId: string; onClose: (cardId: string, outcome: DecisionCloseOutcome, note: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  if (!open) {
    return (
      <button type="button" className="mt-2 cursor-pointer rounded-md border border-transparent px-0 py-0.5 text-xs text-muted underline-offset-2 hover:underline" onClick={() => setOpen(true)}>
        Close…
      </button>
    );
  }
  const close = (outcome: DecisionCloseOutcome) => { onClose(cardId, outcome, note.trim() || null); setOpen(false); };
  return (
    <div className="mt-2 flex flex-col gap-2 border-t border-line pt-2" role="group" aria-label="Close this decision">
      <label className="block text-xs text-muted" htmlFor={`decision-close-${cardId}`}>Close this card (note optional)</label>
      <input
        id={`decision-close-${cardId}`}
        className={`${FIELD} w-full text-[15px]`}
        maxLength={DECISION_NOTE_MAX_LENGTH}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="e.g. shipped in PR 12"
      />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={`${ANSWER} border-line bg-panel`} onClick={() => close('done')}>Done</button>
        <button type="button" className={`${ANSWER} border-line`} onClick={() => close('dropped')}>Dropped</button>
        <button type="button" className="cursor-pointer rounded-md border border-transparent px-2.5 py-1 text-[13px] text-muted" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}

export function DecisionCardView({
  card,
  me,
  participants = [],
  recipient = null,
  onPosition,
  onClose,
}: {
  card: DecisionCard;
  me: Sender | null;
  participants?: readonly Participant[];
  /** Whom the card's message is addressed to: they may close it, as may its creator and a human. */
  recipient?: Sender | null;
  onPosition?: (cardId: string, stance: DecisionStance, note: string | null) => void;
  onClose?: (cardId: string, outcome: DecisionCloseOutcome, note: string | null) => void;
}) {
  const roster = participants.map((p) => p.name);
  const closed = Boolean(card.closed_at);
  const agreed = cardIsAgreed(card, roster);
  const mayClose = Boolean(onClose && me && !closed && canCloseDecision(me, card, recipient, participants));
  const byName = new Map(card.positions.map((p) => [p.participant, p]));
  const mine = me ? byName.get(me) : undefined;
  const [note, setNote] = useState(mine?.note ?? '');
  // The answer the reader gave last, as it is stored: its button is shown as the chosen one.
  const chosen = mine?.stance ?? null;
  const trimmed = note.trim() || null;
  const waiting = decisionWaiting(card, recipient, participants, me);

  const submit = (stance: DecisionStance) => {
    if (!onPosition || !me) return;
    if (stance === 'object' && !trimmed) return;
    onPosition(card.id, stance, trimmed);
  };

  return (
    <section
      className={`mt-2 rounded-md border p-3 ${closed ? 'border-line bg-[#14171d] opacity-70' : agreed ? 'border-decision/60 bg-decision/10' : 'border-line bg-[#14171d]'}`}
      aria-label={`Decision: ${card.prompt}`}
    >
      {!closed && (
        <p className={`m-0 mb-2 rounded-md border px-2 py-1 text-[13px] font-semibold ${WAITING_TONE[waiting.tone]}`} data-waiting={waiting.tone} role="status">{waiting.banner}</p>
      )}
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="m-0 text-[15px] font-semibold leading-[1.5]">{card.prompt}</h3>
        {agreed && <span className="text-xs font-semibold uppercase tracking-[.06em] text-decision">Agreed</span>}
      </div>
      {closed && <p className="mb-0 mt-1 text-[13px] text-muted" data-testid="decision-closed">{closedLine(card, participants)}</p>}
      <p className="mb-0 mt-2 text-[11px] font-semibold uppercase tracking-[.06em] text-muted">Needed</p>
      <ul className="m-0 mt-1 flex list-none flex-col gap-1 p-0">
        {waiting.needed.map((name) => {
          const pos = byName.get(name);
          return (
            <li key={name} className="flex flex-wrap items-baseline gap-1.5 text-[15px] leading-[1.5]" data-needed={name}>
              <span className="font-semibold" style={{ color: colorOf(name, participants) }}>{name === me ? 'You' : labelOf(name, participants)}</span>
              <AnswerPill stance={pos?.stance ?? null} />
              {pos?.note && <span>{pos.note}</span>}
            </li>
          );
        })}
      </ul>
      {waiting.optional.length > 0 && (
        <>
          <p className="mb-0 mt-2 text-[11px] font-semibold uppercase tracking-[.06em] text-muted">May weigh in (not needed)</p>
          <ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0 text-[13px] text-muted">
            {waiting.optional.map((name) => {
              const pos = byName.get(name);
              return (
                <li key={name} className="flex flex-wrap items-baseline gap-1.5 opacity-80" data-optional={name}>
                  <span>{name === me ? 'You' : labelOf(name, participants)}</span>
                  {pos ? <><AnswerPill stance={pos.stance} />{pos.note && <span>{pos.note}</span>}</> : <span>can weigh in in the thread</span>}
                </li>
              );
            })}
          </ul>
        </>
      )}
      <p className="mb-0 mt-2 text-xs text-muted" data-footer>{waiting.footer}</p>
      {participants.some((p) => p.name === me && p.kind === 'human') && (
        <p className="mb-0 mt-2 text-xs text-muted">{HUMAN_DECISION_HINT}</p>
      )}
      <p className="mb-0 mt-2 text-xs text-muted">{DECISION_HINT}</p>
      {onPosition && me && !agreed && !closed && canRecordDecisionPosition(me, recipient, participants) && (
        <div className="mt-2 flex flex-col gap-2">
          <label className="block text-xs text-muted" htmlFor={`decision-note-${card.id}`}>Note (optional for Agree, required for Object)</label>
          <input
            id={`decision-note-${card.id}`}
            className={`${FIELD} w-full text-[15px]`}
            maxLength={DECISION_NOTE_MAX_LENGTH}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="And say why"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={`${ANSWER} ${chosen === 'agree' ? 'border-ok bg-ok/20 text-ok' : 'border-line bg-panel'}`}
              aria-pressed={chosen === 'agree'}
              data-tour="agree"
              onClick={() => submit('agree')}
            >Agree</button>
            <button
              type="button"
              className={`${ANSWER} ${chosen === 'object' ? 'border-bad bg-bad/20 text-bad' : 'border-line'}`}
              aria-pressed={chosen === 'object'}
              disabled={!trimmed}
              onClick={() => submit('object')}
            >Object, and say why</button>
          </div>
        </div>
      )}
      {mayClose && onClose && <CloseDecision cardId={card.id} onClose={onClose} />}
    </section>
  );
}

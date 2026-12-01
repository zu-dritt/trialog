// Open decisions waiting on someone: the status-bar chip (playground #1186, #1188) and the
// server rule that an agent cannot Agree on a human-addressed decision.
import { decisionIsAgreed, isVoter, labelOf, type DecisionCard, type Participant, type Sender } from './shared';

/** A decision card together with the message it lives on, for the list and the chip. */
export interface DecisionListing {
  decision: DecisionCard;
  recipient: Sender | null;
  room: string;
}

/**
 * Why a participant may not record a stance, or null when they may. The participant is always the
 * token holder. When the card is addressed to a human, only that human may Agree or Object
 * ('forbidden'). Otherwise (to everyone, or to an agent) only a voter may ('not a voter'): everyone
 * while DECISION_VOTERS is unset.
 */
export function decisionPositionRefusal(
  participant: Sender,
  recipient: Sender | null,
  participants: readonly Participant[],
): 'forbidden' | 'not a voter' | null {
  const addressee = recipient ? participants.find((p) => p.name === recipient) : undefined;
  if (addressee?.kind === 'human') return participant === recipient ? null : 'forbidden';
  return isVoter(participants.find((p) => p.name === participant)) ? null : 'not a voter';
}

/** Whether a participant may record a stance (see decisionPositionRefusal). */
export function canRecordDecisionPosition(
  participant: Sender,
  recipient: Sender | null,
  participants: readonly Participant[],
): boolean {
  return decisionPositionRefusal(participant, recipient, participants) === null;
}

/**
 * Whether the creator's own Agree is recorded when a card is raised («proposing counts as agreeing»).
 * Not for a non-voter on a card to everyone or to an agent: their Agree couldn't be recorded later
 * either. A card to a human keeps the creator's Agree, as before (it never decides that card).
 */
export function creatorAgreesOnCreate(creator: Sender, recipient: Sender | null, participants: readonly Participant[]): boolean {
  return decisionPositionRefusal(creator, recipient, participants) !== 'not a voter';
}

/** The voters among `roster`: the names DECISION_VOTERS keeps (all of them while it is unset). */
export function votersOf(roster: readonly string[], participants: readonly Participant[]): string[] {
  return roster.filter((n) => isVoter(participants.find((p) => p.name === n)));
}

/**
 * Who may close a card (hub #2178): the one who raised it, the one it is addressed to, and any
 * human participant (the orchestrator). Everyone else gets 403.
 */
export function canCloseDecision(
  participant: Sender,
  card: Pick<DecisionCard, 'creator'>,
  recipient: Sender | null,
  participants: readonly Participant[],
): boolean {
  if (participant === card.creator) return true;
  if (recipient && participant === recipient) return true;
  return participants.some((p) => p.name === participant && p.kind === 'human');
}

/** Whether a card is still open: not closed. Agreed cards stay open until someone closes them. */
export const decisionIsOpen = (card: Pick<DecisionCard, 'closed_at'>): boolean => !card.closed_at;

/** The muted line on a closed card: «Closed · done», then who closed it and their note. */
export function closedLine(card: Pick<DecisionCard, 'close_outcome' | 'closed_by' | 'close_note'>, participants: readonly Participant[] = []): string {
  const by = card.closed_by ? ` by ${labelOf(card.closed_by, participants)}` : '';
  const note = card.close_note ? `: ${card.close_note}` : '';
  return `Closed · ${card.close_outcome ?? 'done'}${by}${note}`;
}

/**
 * When a decision is addressed to a human, it is agreed once that human has agreed (agents
 * cannot record a stance on their behalf, so "everyone" would never complete). Otherwise every
 * current participant must agree, as before.
 */
export function decisionShouldMarkAgreed(
  card: Pick<DecisionCard, 'positions'>,
  roster: readonly string[],
  recipient: Sender | null,
  participants: readonly Participant[],
): boolean {
  if (recipient && participants.some((p) => p.name === recipient && p.kind === 'human')) {
    return card.positions.some((p) => p.participant === recipient && p.stance === 'agree');
  }
  return decisionIsAgreed(card, votersOf(roster, participants));
}

/**
 * Still waiting on `me`: not yet agreed, not closed, `me` may answer it (canRecordDecisionPosition:
 * pass `participants` for DECISION_VOTERS), `me` has not answered, and it is addressed to them or to
 * everyone. A card to a desk that isn't a voter waits on nobody there.
 */
export function waitingOnMe(
  listing: Pick<DecisionListing, 'decision' | 'recipient'>,
  me: Sender,
  participants: readonly Participant[] = [],
): boolean {
  const { decision, recipient } = listing;
  if (decision.agreed_at || decision.closed_at) return false;
  if (decision.positions.some((p) => p.participant === me)) return false;
  if (!canRecordDecisionPosition(me, recipient, participants)) return false;
  return recipient === me || recipient === null;
}

export function openDecisionsFor(
  listings: readonly DecisionListing[],
  me: Sender,
  participants: readonly Participant[] = [],
): DecisionListing[] {
  return listings.filter((item) => waitingOnMe(item, me, participants));
}

export function openDecisionChipLabel(count: number): string {
  return count === 1 ? '🗳 1 decision' : `🗳 ${count} decisions`;
}

/** The first line of a prompt, shortened for the chip's list. */
export function promptPreview(prompt: string, max = 80): string {
  const line = prompt.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  const chars = [...line];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : line;
}

/**
 * Who a decision waits on (card rm_d36777da110d89b2, after decision #1839 read as «waiting for
 * everyone» when only the orchestrator's answer counted). The same rule as the server
 * (decisionShouldMarkAgreed, canRecordDecisionPosition): a card addressed to a human needs that
 * one answer, and only they can answer; the others can weigh in in the thread. A card to an agent
 * or to all needs everyone. Seen from `me`:
 * - `you`: your answer is missing («Waiting on you only», or «Waiting on you, and Grok»);
 * - `others`: only others' answers are missing («Waiting on Grok, Google — nothing for you yet»);
 * - `objected`: every needed answer is in, and someone objected («All in · Grok objected», amber);
 * - `all-in`: every needed answer is in, none objecting («All in»).
 * The banner adds «· Grok objected» when anyone objected.
 */
export interface DecisionWaiting {
  tone: 'you' | 'others' | 'objected' | 'all-in';
  /** Whose answers count, in roster order. */
  needed: string[];
  /** Who isn't needed: on a card to a human, the others (they can weigh in in the thread). */
  optional: string[];
  /** Needed and not answered yet. */
  missing: string[];
  /** Anyone (needed or not) who objected. */
  objected: string[];
  banner: string;
  footer: string;
}

const names = (list: readonly string[], me: Sender | null, participants: readonly Participant[]): string =>
  list.map((n) => (n === me ? 'you' : labelOf(n, participants))).join(', ');

export function decisionWaiting(
  card: Pick<DecisionCard, 'positions'>,
  recipient: Sender | null,
  participants: readonly Participant[],
  me: Sender | null,
): DecisionWaiting {
  const roster = participants.length ? participants.map((p) => p.name) : [...new Set(card.positions.map((p) => p.participant))];
  // Only a human addressee narrows it: the server marks a card to an agent agreed only when everyone agrees.
  const human = recipient && participants.some((p) => p.name === recipient && p.kind === 'human') ? recipient : null;
  // A card to everyone or to an agent needs the voters (DECISION_VOTERS; everyone while unset).
  const needed = human ? [human] : votersOf(roster, participants);
  const optional = roster.filter((n) => !needed.includes(n));
  const answered = new Set(card.positions.map((p) => p.participant));
  const missing = needed.filter((n) => !answered.has(n));
  const objected = [...roster, ...card.positions.map((p) => p.participant)]
    .filter((n, i, all) => all.indexOf(n) === i && card.positions.some((p) => p.participant === n && p.stance === 'object'));
  const tone = me !== null && missing.includes(me) ? 'you' : missing.length ? 'others' : objected.length ? 'objected' : 'all-in';
  const rest = missing.filter((n) => n !== me);
  const head = tone === 'you' ? (rest.length ? `Waiting on you, and ${names(rest, me, participants)}` : 'Waiting on you only')
    : tone === 'others' ? `Waiting on ${names(missing, me, participants)} — nothing for you yet`
      : 'All in';
  const banner = objected.length ? `${head} · ${names(objected, me, participants)} objected` : head;
  const footer = !human ? (optional.length ? `Answers count from ${names(needed, me, participants)}. Others can weigh in in the thread.` : "Everyone's answer counts.")
    : human === me ? 'Only your answer decides. Others can weigh in in the thread.'
      : `Only ${labelOf(human, participants)}'s answer decides. Others can weigh in in the thread.`;
  return { tone, needed, optional, missing, objected, banner, footer };
}

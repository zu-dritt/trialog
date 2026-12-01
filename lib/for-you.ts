// «What waits on you» (roadmap card from playground #1462–#1464, after Will Larson's /my-open-work):
// one list of what only this person can move on, built from the hub's own data. Nothing is stored.
// - decisions addressed to them (or to everyone) that they haven't answered yet;
// - roadmap cards that wait on a human (the red LED), unless a merge has settled them;
// - an agent's flight that waits on them («waiting "David: merge PR 37"»).
// Each item says what to do and links to where it is done.
// Blocking items first (roadmap card «iPhone «Needs me» home: blocking items first»): open
// decisions, then waits and red cards that name a PR (any repository's: it waits all the same),
// then the other waits and cards, then agents gone quiet; oldest first within each.
import { maybeStale, settledByMerge, waitingOn } from '../app/waits';
import { openDecisionsFor, promptPreview, type DecisionListing } from './open-decisions';
import { levelFor, type PageLevel } from './paging';
import { cardStatus, unblockHref, type RoadmapItem } from './roadmap';
import type { Flight, Participant } from './shared';
import { silentAgents } from './silent';
import type { Message } from './core';

export interface ForYouItem {
  kind: 'decision' | 'card' | 'flight' | 'silent';
  /** Stable across polls: the decision, the card or the agent it is about. */
  key: string;
  /** What to do, in a line: «Agree or Object: …», «Card: …», «Grok waits: …». */
  text: string;
  /** Where to do it: the message in the hub, the card on the roadmap, or the address in the card's note. */
  href: string | null;
  /** When it started waiting, for the order within its group (oldest first; see blockingRank). */
  since: string;
  /** For a decision: the message to jump to in the hub, and its room. For a wait: the agent's message about it (waitMessage), when there is one. */
  message?: { id: number; room: string };
  /** For a wait or an agent gone quiet: the agent, so the list can show who in their colour. */
  by?: string;
  /** For a wait: set over half an hour ago and its agent has written since, so it may be over (app/waits.ts, maybeStale). */
  stale?: boolean;
  /** For a decision: its card, so the list can Agree or Object in place. `to_you` when it is addressed to you alone (it paged you as «needs you»), not to everyone. */
  decision?: { id: string; to_you?: boolean };
  /** For a wait: how loud its push was asked to be, judged on the whole flight text as the push sender does (lib/push.ts), not on the one step shown here. */
  level?: PageLevel;
}

export function forYou(input: {
  me: string;
  participants: readonly Participant[];
  decisions: readonly DecisionListing[];
  roadmap: readonly RoadmapItem[];
  flights: readonly Flight[];
  merged: ReadonlySet<number>;
  repo: string | null;
  now: number;
  /** The latest messages, for agents that went quiet after being asked (lib/silent.ts). */
  messages?: readonly Pick<Message, 'id' | 'sender' | 'recipient' | 'text' | 'room' | 'created_at'>[];
}): ForYouItem[] {
  const { me, participants, decisions, roadmap, flights, merged, repo, now, messages = [] } = input;
  const person = participants.find((p) => p.name === me);
  // Only a human gives goes; an agent's list is the decisions addressed to it, nothing more.
  const human = person?.kind === 'human';
  const items: ForYouItem[] = [];
  for (const d of openDecisionsFor(decisions, me, participants)) {
    items.push({ kind: 'decision', key: `decision-${d.decision.id}`, text: `Agree or Object: ${promptPreview(d.decision.prompt.replace(/^@\w+\s+/, ''), 90)}`, href: null, since: d.decision.created_at, message: { id: d.decision.message_id, room: d.room }, decision: { id: d.decision.id, ...(d.recipient === me ? { to_you: true } : {}) } });
  }
  if (human) {
    const humans = participants.filter((p) => p.kind === 'human').flatMap((p) => [p.name, p.label ?? '']).filter(Boolean);
    for (const card of roadmap) {
      const status = cardStatus(card, now, humans);
      if (status?.tone !== 'blocked' || settledByMerge(card.note, merged, repo)) continue;
      // `since` is the card's last edit: the hub doesn't record when a card turned red (that would be a new column).
      items.push({ kind: 'card', key: `card-${card.id}`, text: `Card: ${card.title}${card.note ? ` (${card.note})` : ''}`, href: unblockHref(card, status) ?? `/roadmap#${card.id}`, since: card.updated_at });
    }
    for (const w of waitingOn(flights, person, merged, repo)) {
      const label = participants.find((p) => p.name === w.by)?.label ?? w.by;
      const flight = flights.find((f) => f.participant === w.by);
      const about = person ? waitMessage(messages, w.by, person, w.since) : null;
      items.push({ kind: 'flight', key: `flight-${w.by}`, text: `${label} waits: ${w.text}`, href: null, since: w.since, by: w.by, ...(about ? { message: about } : {}), ...(maybeStale(w, now) ? { stale: true } : {}), level: levelFor({ kind: 'flight', text: flight?.text ?? w.text }) });
    }
    for (const s of silentAgents(messages, participants, now)) {
      const label = participants.find((p) => p.name === s.agent)?.label ?? s.agent;
      items.push({ kind: 'silent', by: s.agent, key: `silent-${s.agent}`, text: `${label} silent ${s.minutes} min since #${s.message.id}: its listener may have stopped`, href: null, since: s.message.created_at, message: { id: s.message.id, room: s.message.room } });
    }
  }
  return items.sort((a, b) => blockingRank(a) - blockingRank(b) || Date.parse(a.since) - Date.parse(b.since));
}

/** How long before its wait an agent's message can still be about it: it often asks first, then sets its flight. */
export const WAIT_MESSAGE_SLACK_MS = 15 * 60_000;

/**
 * The message a wait is about (card rm_2831adc7e68287dd): the agent's latest message since it
 * started waiting (or a quarter of an hour before), one addressed to that human or naming them
 * first. Null when the agent has said nothing in that time; the wait then opens its flight.
 */
export function waitMessage(
  messages: readonly Pick<Message, 'id' | 'sender' | 'recipient' | 'text' | 'room' | 'created_at'>[],
  agent: string,
  human: Pick<Participant, 'name' | 'label'>,
  since: string,
): { id: number; room: string } | null {
  const from = Date.parse(since) - WAIT_MESSAGE_SLACK_MS;
  const mine = messages.filter((m) => m.sender === agent && Date.parse(m.created_at) >= from).sort((a, b) => b.id - a.id);
  const names = [human.name, human.label].filter((n): n is string => !!n).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const naming = new RegExp(`(?:^|[^\\p{L}\\p{N}_])@?(?:${names.join('|')})(?![\\p{L}\\p{N}_])`, 'iu');
  const pick = mine.find((m) => m.recipient === human.name || naming.test(m.text)) ?? mine[0];
  return pick ? { id: pick.id, room: pick.room } : null;
}

/** «PR 160», «pull request #12», «other-app PR 36» or a GitHub pull request address. */
const NAMES_A_PR = /\b(?:PR|pull request)\s?#?\d+\b|github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i;

/**
 * Where an item goes on the list, lowest first: 0 an open decision (only an answer moves it),
 * 1 a wait or a red card that names a PR («David: merge PR 160»), 2 any other wait or card,
 * 3 an agent gone quiet (it may only need its listener restarted), or a wait that may be over.
 */
export function blockingRank(item: Pick<ForYouItem, 'kind' | 'text' | 'stale'>): number {
  if (item.kind === 'decision') return 0;
  if (item.kind === 'silent' || item.stale) return 3;
  return NAMES_A_PR.test(item.text) ? 1 : 2;
}

/** The morning push (slice 2): the count and the first item (the most blocking), short enough for a lock screen. */
export function forYouPushText(items: readonly ForYouItem[]): string {
  const first = items[0]?.text ?? '';
  const head = `⛔ ${items.length} for you`;
  if (!first) return head;
  const line = [...first].length > 110 ? `${[...first].slice(0, 109).join('')}…` : first;
  return items.length === 1 ? `${head}: ${line}` : `${head}. First: ${line}`;
}

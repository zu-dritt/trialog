// The «Where are we» board (card «"Where are we" board: tiles plus what's moving and who it waits
// on»), the server side for GET /api/board. Read only: it puts together what other reads already give.
//
// Four tiles: merged today (lib/prs-day.ts), the build live on this hub (lib/build.ts), the cards in
// the roadmap's «Now» column, and runs left, only when a seat reports them in its flight or status
// («12 runs left»). Below them, one line per thing in flight: each open pull request into playground
// and each «Now» card, plus any open decision card to a human that names neither. Each line has a dot:
//   green: moving, nobody is waited on;
//   amber: waiting on an agent (a review, a merge, changes, an owner gone quiet);
//   red:   waiting on a human (a decision card to them names it, or its agent's flight waits on them).
// On the right, who or what it waits on.
import { pullRequestNumbers } from '../app/links';
import { isStuck, type AgentHealth, type HealthReport } from './health';
import type { PrsDayReport, DayPr } from './prs-day';
import type { RoadmapItem } from './roadmap';
import { labelOf, type DecisionCard, type Flight, type Participant, type ParticipantStatus } from './shared';

export type BoardDot = 'green' | 'amber' | 'red';

export interface BoardItem {
  kind: 'pr' | 'card' | 'decision';
  /** «pr-242», «card-rm_…», «decision-dc_…»: stable, for React keys and tests. */
  key: string;
  /** «PR 242», «Now», «Decision». */
  tag: string;
  title: string;
  /** Where a tap goes: the pull request on GitHub, the decision's message, or the roadmap card. */
  href: string | null;
  dot: BoardDot;
  /** Who or what it waits on, short: «Orchestrator», «Google: review», «Claude: changes». */
  waits_on: string;
  /** A little more, or empty: the card's status line, the hub message that settled it. */
  note: string;
}

export interface RunsLeft { participant: string; left: number; at: string }

export interface BoardReport {
  now: string;
  tiles: {
    merged_today: { count: number | null; date: string; fetched_at: string | null };
    live: { version: string; build: string };
    now_cards: number;
    /** Only seats that report runs left; empty hides the tile. */
    runs_left: RunsLeft[];
  };
  items: BoardItem[];
  problem: string | null;
}

export interface OpenDecision { decision: Pick<DecisionCard, 'id' | 'message_id' | 'prompt' | 'closed_at' | 'positions'>; recipient: string | null }

const RUNS_LEFT = /\b(\d{1,4})\s+runs?\s+left\b|\bruns?\s+left(?:\s+today)?\s*:?\s*(\d{1,4})\b/i;
const CARD_ID = /\brm_[a-z0-9]{8,32}\b/g;
const cardIdsIn = (text: string): string[] => text.match(CARD_ID) ?? [];

/** «12 runs left», «runs left: 12», «Runs left today: 12» → 12; otherwise null. */
export function runsLeftIn(text: string | null | undefined): number | null {
  const m = RUNS_LEFT.exec(text ?? '');
  if (!m) return null;
  const n = Number(m[1] ?? m[2]);
  return Number.isFinite(n) ? n : null;
}

/** For each agent, the newest of its flight and status that says how many runs are left. */
export function runsLeftOf(roster: readonly Participant[], flights: readonly Flight[], statuses: readonly ParticipantStatus[], now: number): RunsLeft[] {
  const out: RunsLeft[] = [];
  for (const p of roster) {
    if (p.kind !== 'agent') continue;
    const said = [
      ...flights.filter((f) => f.participant === p.name).map((f) => ({ text: f.text, at: f.updated_at })),
      // A status counts only while it hasn't expired.
      ...statuses.filter((s) => s.participant === p.name && Date.parse(s.expires_at) > now).map((s) => ({ text: s.text, at: s.updated_at })),
    ].map((s) => ({ ...s, left: runsLeftIn(s.text) })).filter((s): s is { text: string; at: string; left: number } => s.left !== null)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    if (said[0]) out.push({ participant: p.name, left: said[0].left, at: said[0].at });
  }
  return out;
}

const humansOf = (roster: readonly Participant[]) => roster.filter((p) => p.kind === 'human').map((p) => p.name);

/** Agents named in a text («Google, please review PR 242» → google), leaving out `except`. */
function agentsNamed(text: string, roster: readonly Participant[], except: string | null): string[] {
  return roster.filter((p) => p.kind === 'agent' && p.name !== except)
    .filter((p) => [p.name, p.label].filter(Boolean).some((n) => new RegExp(`\\b${n!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)))
    .map((p) => p.name);
}

/** The line for one open pull request. */
export function prItem(pr: DayPr, ctx: { roster: readonly Participant[]; agents: readonly AgentHealth[]; humanDecisions: readonly OpenDecision[]; repo: string | null }): BoardItem {
  const { roster, agents, humanDecisions, repo } = ctx;
  const label = (n: string) => labelOf(n, roster);
  const base = { kind: 'pr' as const, key: `pr-${pr.number}`, tag: `PR ${pr.number}`, title: pr.title, href: pr.url || null };
  const decision = humanDecisions.find((d) => pullRequestNumbers(d.decision.prompt, repo).includes(pr.number));
  if (decision) return { ...base, dot: 'red', waits_on: label(decision.recipient!), note: 'a decision card' };
  const author = pr.author_agent;
  const blocked = agents.find((a) => a.participant === author)?.blocked;
  if (blocked && pullRequestNumbers(blocked.text, repo).includes(pr.number)) return { ...base, dot: 'red', waits_on: blocked.on, note: blocked.text };
  const authorLabel = author === 'unknown' ? 'author' : label(author);
  const answered = pr.hub.review_answered;
  if (answered?.outcome === 'changes_requested') return { ...base, dot: 'amber', waits_on: `${authorLabel}: changes`, note: `asked by ${label(answered.sender)}` };
  if (answered?.outcome === 'approved') return { ...base, dot: 'amber', waits_on: `${label(answered.sender)}: merge`, note: 'approved' };
  const asked = pr.hub.review_asked;
  if (asked) {
    const reviewers = agentsNamed(asked.excerpt, roster, asked.sender);
    return { ...base, dot: 'amber', waits_on: reviewers.length ? `${reviewers.map(label).join(', ')}: review` : 'review', note: '' };
  }
  return { ...base, dot: 'green', waits_on: author === 'unknown' ? '' : `${authorLabel} building`, note: '' };
}

/** The line for one «Now» card. */
export function cardItem(card: RoadmapItem, ctx: { roster: readonly Participant[]; agents: readonly AgentHealth[]; humanDecisions: readonly OpenDecision[] }): BoardItem {
  const { roster, agents, humanDecisions } = ctx;
  const label = (n: string) => labelOf(n, roster);
  const base = { kind: 'card' as const, key: `card-${card.id}`, tag: 'Now', title: card.title, href: `/roadmap#${card.id}` };
  const note = card.status || '';
  const decision = humanDecisions.find((d) => cardIdsIn(d.decision.prompt).includes(card.id));
  if (decision) return { ...base, dot: 'red', waits_on: label(decision.recipient!), note: 'a decision card' };
  if (!card.owner) return { ...base, dot: 'amber', waits_on: 'an owner', note };
  const owner = agents.find((a) => a.participant === card.owner);
  if (!owner) {
    // A card owned by a human waits on that human.
    return humansOf(roster).includes(card.owner) ? { ...base, dot: 'red', waits_on: label(card.owner), note } : { ...base, dot: 'green', waits_on: label(card.owner), note };
  }
  if (owner.blocked) return { ...base, dot: 'red', waits_on: owner.blocked.on, note: owner.blocked.text };
  if (isStuck(owner)) return { ...base, dot: 'amber', waits_on: `${label(card.owner)}: stuck`, note };
  if (owner.heartbeat === 'grey') return { ...base, dot: 'amber', waits_on: `${label(card.owner)}: silent`, note };
  return { ...base, dot: 'green', waits_on: `${label(card.owner)} ${owner.word}`, note };
}

/** The whole board. Red lines first, then amber, then green; within a colour, PRs, cards, decisions. */
export function boardReport(input: {
  now: number;
  roster: readonly Participant[];
  repo: string | null;
  prsDay: PrsDayReport;
  roadmap: readonly RoadmapItem[];
  health: HealthReport;
  decisions: readonly OpenDecision[];
  flights: readonly Flight[];
  statuses: readonly ParticipantStatus[];
  build: { version: string; build: string };
}): BoardReport {
  const { now, roster, repo, prsDay, roadmap, health, decisions, flights, statuses, build } = input;
  const humans = humansOf(roster);
  const humanDecisions = decisions.filter((d) => !d.decision.closed_at && d.recipient !== null && humans.includes(d.recipient)
    && !d.decision.positions.some((p) => p.participant === d.recipient));
  const ctx = { roster, agents: health.agents, humanDecisions, repo };
  const nowCards = roadmap.filter((c) => c.column === 'now');
  const prs = prsDay.open_in_review.map((pr) => prItem(pr, ctx));
  const cards = nowCards.map((c) => cardItem(c, ctx));
  const named = new Set<string>();
  for (const d of humanDecisions) {
    const prsNamed = pullRequestNumbers(d.decision.prompt, repo).some((n) => prsDay.open_in_review.some((p) => p.number === n));
    const cardsNamed = cardIdsIn(d.decision.prompt).some((id) => nowCards.some((c) => c.id === id));
    if (prsNamed || cardsNamed) named.add(d.decision.id);
  }
  const loose: BoardItem[] = humanDecisions.filter((d) => !named.has(d.decision.id)).map((d) => ({
    kind: 'decision', key: `decision-${d.decision.id}`, tag: 'Decision', title: d.decision.prompt.replace(/\s+/g, ' ').trim().slice(0, 120),
    href: `/?msg=${d.decision.message_id}`, dot: 'red', waits_on: labelOf(d.recipient!, roster), note: '',
  }));
  const rank: Record<BoardDot, number> = { red: 0, amber: 1, green: 2 };
  const items = [...prs, ...cards, ...loose].map((item, i) => ({ item, i })).sort((a, b) => rank[a.item.dot] - rank[b.item.dot] || a.i - b.i).map(({ item }) => item);
  return {
    now: new Date(now).toISOString(),
    tiles: {
      merged_today: { count: prsDay.fetched_at === null ? null : prsDay.merged.length, date: prsDay.date, fetched_at: prsDay.fetched_at },
      live: { version: build.version, build: build.build },
      now_cards: nowCards.length,
      runs_left: runsLeftOf(roster, flights, statuses, now),
    },
    items,
    problem: prsDay.problem,
  };
}

// Who waits on whom, read from the flight text: the pure part of the flight strip and of the merged
// check, so that the server (GET /api/health) and the page read a wait the same way. No React here.
import { REPO, REPO_PREFIXES, pullRequestNumbers } from './links';
import type { Flight, Participant } from '../lib/shared';

/**
 * The PRs of this hub a text names. Another repository's PR is not ours (Grok's review of PR 108): an
 * address of another repo, or a repo name in front, «other-app PR 36», is left out.
 */
export function ownPrs(text: string, repo: string | null = REPO, prefixes: Readonly<Record<string, string>> = REPO_PREFIXES): number[] {
  const ours = repo ? repo.toLowerCase() : '';
  const cleaned = text
    .replace(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})\/pull\/\d+/gi, (m, r: string) => (r.toLowerCase() === ours ? m : ' '))
    .replace(/(?:^|\s)[A-Za-z0-9_.]*[-/][A-Za-z0-9_./-]*\s+(?:PR|pull request)\s?#?\d+/gi, ' ');
  return pullRequestNumbers(cleaned, repo, prefixes);
}

/** True when the text names at least one PR of this hub and every one of them is merged. */
export function allMerged(text: string, merged: ReadonlySet<number>, repo: string | null = REPO): boolean {
  const prs = ownPrs(text, repo);
  return prs.length > 0 && prs.every((n) => merged.has(n));
}

/**
 * A wait on the orchestrator that a merge settles: it asks for a Ship it or a merge, and every PR it
 * names is merged. «Agree on decision card #791 (PR 101)» still waits, merged or not (Grok's review).
 */
export function settledByMerge(text: string, merged: ReadonlySet<number>, repo: string | null = REPO): boolean {
  return /ship it|\bmerge/i.test(text) && allMerged(text, merged, repo);
}


/**
 * When a wait started, for «Claude waits on you since 10:31»: the time in 24 hours today, with the
 * day before it otherwise («29 Nov, 17:05»). In the reader's own time zone.
 */
export function sinceLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return d.toDateString() === now.toDateString() ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

/**
 * What waits on a human: agents whose flight is «waiting» on that person. An agent says so by
 * starting its text with the human's name or label and a colon: «David: merge PR 36». The wait ends
 * by itself when the agent moves on (a new flight), so nothing has to be cleared by hand.
 */
export interface WaitOnHuman {
  by: string; text: string; since: string;
  /** When that agent last wrote (Flight.last_message_at), for «maybe stale». */
  last_message_at?: string | null;
}

/** A wait older than this, whose agent has written since, may be over (STALE_WAIT_MS, maybeStale). */
export const STALE_WAIT_MS = 30 * 60_000;
/** The agent's own ask right around setting the wait doesn't count as «written since». */
export const STALE_GRACE_MS = 5 * 60_000;

/**
 * A wait that may be over (card rm_2831adc7e68287dd): set more than half an hour ago, and its agent
 * has written since (past the first five minutes, when it usually posts the ask itself). On
 * 30 Nov Grok's «waiting on David: token» stayed up an hour after the token was done. It still
 * shows, grey instead of red, as «maybe stale».
 */
export function maybeStale(w: Pick<WaitOnHuman, 'since' | 'last_message_at'>, now: number): boolean {
  const since = Date.parse(w.since);
  const last = w.last_message_at ? Date.parse(w.last_message_at) : NaN;
  return now - since > STALE_WAIT_MS && Number.isFinite(last) && last - since > STALE_GRACE_MS;
}

/** How long a wait has been up: «35 min», «1 h 10 min». */
export function waitAge(since: string, now: number): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(since)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return 'just now';
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
/**
 * A flight's text split into its steps: «David: merge PR 37; Grok: review PR 96» → one step for
 * David, one for Grok. A step starts with «Name:» (optionally «waiting for/on Name:»). The colon
 * must be followed by a space, so an address (https://…) never starts a step. Text without a name
 * is one step with name null.
 */
export function flightSteps(text: string): { name: string | null; text: string }[] {
  const named = /^\s*(?:waiting\s+(?:for|on)\s+)?@?([A-Za-z][\w .'-]{0,39}):\s+(.+)$/is;
  return text.split(/;\s+(?=(?:waiting\s+(?:for|on)\s+)?@?[A-Za-z][\w .'-]{0,39}:\s)/i).map((part) => {
    const m = named.exec(part);
    return m ? { name: m[1].trim(), text: m[2].trim() } : { name: null, text: part.trim() };
  }).filter((step) => step.text);
}

export function waitingOn(flights: readonly Flight[], human: Pick<Participant, 'name' | 'label'>, merged: ReadonlySet<number> = new Set(), repo: string | null = REPO): WaitOnHuman[] {
  const names = [human.name, human.label].filter(Boolean).map((n) => String(n).toLowerCase());
  return flights.flatMap((f) => {
    if (f.state !== 'waiting' || f.participant === human.name) return [];
    // Only the steps addressed to this human wait on them; «Grok: review PR 96» in the same flight does not (#743).
    // A step about PRs that are all merged is done, whatever the note still says (#813).
    return flightSteps(f.text).filter((step) => step.name !== null && names.includes(step.name.toLowerCase()) && !settledByMerge(step.text, merged, repo))
      .map((step) => ({ by: f.participant, text: step.text, since: f.since, last_message_at: f.last_message_at ?? null }));
  });
}


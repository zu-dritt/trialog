// Today's merged pull requests, for the «PRs today: n/100» chip (playground #1357, #1359).
// The count is the number of pull requests merged into the repository since midnight
// Europe/Zurich, any base branch: that is the number Claude and Grok used for the day's goal.
// Merges are read with the same GitHub headers as the streak (lib/streak.ts, TRIALOG_REPO, optional
// TRIALOG_GITHUB_TOKEN). One page, sorted by updated descending, is enough: a PR merged today was
// updated today. The list is cached for one minute when a token is set, and five minutes without
// one, so the chip never uses up GitHub's unauthenticated hourly limit (shared with the streak
// and health). Nothing is stored. Without a repository, or when GitHub is out of reach and there
// is no last list, there is no count and the chip stays hidden.

import { repoOf } from '../app/links';
import { githubHeaders, type Merge } from './streak';

export const PRS_TODAY_GOAL = 100;
/** Cache when TRIALOG_GITHUB_TOKEN is set (the budget is then 5,000 requests an hour). */
export const PRS_TODAY_CACHE_MS = 60_000;
/** Cache when there is no token, so the unauthenticated limit of 60 requests an hour is not used up. */
export const PRS_TODAY_CACHE_MS_NO_TOKEN = 5 * 60_000;
export const PRS_TODAY_TZ = 'Europe/Zurich';

/** One page, newest updates first: every PR merged today is among them. */
export function recentMergesUrl(repo: string): string {
  return `https://api.github.com/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1`;
}

export interface PrsTodayReport {
  count: number | null;
  goal: number;
  /** The calendar day in Europe/Zurich that was counted, «YYYY-MM-DD». */
  day: string;
  repo: string | null;
  /** Why the count could not be read, or null. A last good list still yields a count. */
  problem: string | null;
  /** When each of today's merges happened, oldest first (for the phone's «PRs today» line). Empty when unknown. */
  merged_at: string[];
  /** When GitHub was read for this count (the cache can be up to five minutes old), or null without a count. */
  fetched_at: string | null;
}

/** One minute with a token, five minutes without. */
export function prsTodayCacheMs(env: Record<string, string | undefined> = process.env): number {
  return env.TRIALOG_GITHUB_TOKEN?.trim() ? PRS_TODAY_CACHE_MS : PRS_TODAY_CACHE_MS_NO_TOKEN;
}

/** The calendar day of `at` in `timeZone`, as «YYYY-MM-DD». */
export function dayInZone(at: Date | number | string, timeZone: string = PRS_TODAY_TZ): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
}

/** How many of `merges` have a `merged_at` on the same calendar day as `now` in `timeZone`. */
export function countMergesOnDay(merges: readonly Merge[], now: Date | number, timeZone: string = PRS_TODAY_TZ): number {
  const day = dayInZone(now, timeZone);
  let n = 0;
  for (const m of merges) {
    const t = Date.parse(m.merged_at);
    if (!Number.isFinite(t)) continue;
    if (dayInZone(t, timeZone) === day) n += 1;
  }
  return n;
}

/** The chip's label, «PRs today: 28/100». */
export function prsTodayLabel(count: number, goal: number = PRS_TODAY_GOAL): string {
  return `PRs today: ${count}/${goal}`;
}

/**
 * «as of 10:42»: when GitHub was last read for the count, in the hub's time zone. The count is
 * cached (one minute with a token, five without), so it can trail the real merges by that much.
 * Empty when the time is unknown.
 */
export function prsTodayAsOf(fetchedAt: string | null | undefined, timeZone: string = PRS_TODAY_TZ): string {
  const t = fetchedAt ? Date.parse(fetchedAt) : NaN;
  if (!Number.isFinite(t)) return '';
  return `as of ${new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t)}`;
}

/** The 100 most recently updated closed pull requests, merged ones only. */
export async function fetchRecentMerges(
  repo: string,
  fetchImpl: typeof fetch = fetch,
  headers: Record<string, string> = githubHeaders(),
): Promise<Merge[]> {
  const res = await fetchImpl(recentMergesUrl(repo), { headers, cache: 'no-store' });
  if (res.status === 403 || res.status === 429) throw new Error(`GitHub's hourly limit is reached (${res.status}); set TRIALOG_GITHUB_TOKEN to raise it`);
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const rows = (await res.json()) as unknown;
  if (!Array.isArray(rows)) throw new Error('GitHub answered something that is not a list');
  const merges: Merge[] = [];
  for (const r of rows as { number?: unknown; title?: unknown; merged_at?: unknown; head?: { ref?: unknown } | null }[]) {
    if (typeof r.number === 'number' && typeof r.merged_at === 'string') {
      const branch = typeof r.head?.ref === 'string' ? r.head.ref : undefined;
      merges.push({ number: r.number, title: String(r.title ?? ''), merged_at: r.merged_at, ...(branch ? { branch } : {}) });
    }
  }
  return merges;
}

const cache = new Map<string, { at: number; merges: Merge[] }>();

/** For tests: forget the cached lists. */
export function clearPrsTodayCache(): void { cache.clear(); }

/**
 * Today's merge count for TRIALOG_REPO. One GitHub page, cached one minute with a token
 * and five minutes without.
 */
export async function loadPrsToday(
  now: number = Date.now(),
  fetchImpl: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env,
): Promise<PrsTodayReport> {
  const goal = PRS_TODAY_GOAL;
  const day = dayInZone(now);
  const repo = repoOf(env.TRIALOG_REPO);
  if (!repo) {
    return { count: null, goal, day, repo: null, problem: 'No repository is set (TRIALOG_REPO), so today\'s merges cannot be counted.', merged_at: [], fetched_at: null };
  }
  const maxAge = prsTodayCacheMs(env);
  const hit = cache.get(repo);
  let merges: Merge[] = hit?.merges ?? [];
  let at = hit?.at ?? now;
  let problem: string | null = null;
  if (hit && now - hit.at < maxAge) {
    merges = hit.merges;
  } else {
    try {
      merges = await fetchRecentMerges(repo, fetchImpl, githubHeaders(env));
      at = now;
      cache.set(repo, { at, merges });
    } catch (e) {
      const why = e instanceof Error ? e.message : 'unknown error';
      problem = `Could not read merges from GitHub (${why}).${hit ? ' Showing the last list.' : ''}`;
      if (!hit) return { count: null, goal, day, repo, problem, merged_at: [], fetched_at: null };
      merges = hit.merges;
    }
  }
  if (problem && merges.length === 0) return { count: null, goal, day, repo, problem, merged_at: [], fetched_at: null };
  const merged_at = mergeTimesOnDay(merges, now);
  return { count: merged_at.length, goal, day, repo, problem, merged_at, fetched_at: new Date(at).toISOString() };
}

/** The `merged_at` of each merge on the same calendar day as `now`, oldest first. */
export function mergeTimesOnDay(merges: readonly Merge[], now: Date | number, timeZone: string = PRS_TODAY_TZ): string[] {
  const day = dayInZone(now, timeZone);
  return merges.map((m) => m.merged_at).filter((t) => Number.isFinite(Date.parse(t)) && dayInZone(t, timeZone) === day).sort((a, b) => Date.parse(a) - Date.parse(b));
}

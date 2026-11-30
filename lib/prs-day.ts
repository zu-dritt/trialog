// One day's pull requests in detail (cards «PRs today: tap the counter» and «Review latency»), for
// GET /api/prs/day. Read only; nothing is stored.
//
// From GitHub, for each pull request merged into `playground` that calendar day in Europe/Zurich:
// number, title, the author agent (the «Author agent:» line of its body; every agent pushes as
// the same GitHub account), who merged it, its size, when it was opened and merged, and its GitHub
// reviews and comments. Plus the pull requests still open against `playground` (not drafts): those
// in review. With TRIALOG_GITHUB_TOKEN that is one GraphQL request; without a token, GitHub's
// GraphQL is closed, so the public REST lists fill in what they can (size, merger and reviews stay
// null or empty). The GitHub part is cached for five minutes per day.
//
// From the hub, for each of them: the first message that asked for its review and the first later
// message by someone else that approved it or asked for changes, matched by the PR's number or
// link in the text, so the review time can be computed. Read fresh on each request.
import { pullRequestNumbers, repoOf } from '../app/links';
import { startOfDay } from './guard';
import { PRS_TODAY_TZ, dayInZone } from './prs-today';
import { githubHeaders } from './streak';
import type { Message } from './core';
import type { Store } from './store';

export const PRS_DAY_BASE = 'playground';
export const PRS_DAY_CACHE_MS = 5 * 60_000;
const EXCERPT = 160;

export interface PrReviewEvent {
  kind: 'review' | 'comment';
  /** For a review: APPROVED, CHANGES_REQUESTED, COMMENTED…; null for a comment. */
  state: string | null;
  /** The GitHub login (agents share one account, so the text often says who it was). */
  by: string | null;
  at: string;
  excerpt: string;
}

export interface HubReviewStep {
  message_id: number;
  sender: string;
  at: string;
  excerpt: string;
}

export interface DayPr {
  number: number;
  title: string;
  url: string;
  /** The roster name, lower case: «claude» from «Author agent: Claude (Opus 5.5 · High)» (or a signature, see authorAgent); «unknown» without one. */
  author_agent: string;
  /** The whole line after «Author agent:», or null. */
  author_line: string | null;
  /** Where `author_agent` came from: the «Author agent:» line, a signature the tool adds, or nothing. */
  author_source: 'line' | 'signature' | 'unknown';
  merged_by: string | null;
  additions: number | null;
  deletions: number | null;
  opened_at: string;
  merged_at: string | null;
  review_events: PrReviewEvent[];
  /** The head commit, for telling a review of an older head from the current round; null when unknown. */
  head_sha?: string | null;
  /** The head commit's checks, all together (GitHub's status rollup): null when unknown (no token, or none yet). */
  ci?: 'success' | 'failure' | 'pending' | null;
  hub: {
    review_asked: HubReviewStep | null;
    review_answered: (HubReviewStep & { outcome: 'approved' | 'changes_requested' }) | null;
    /** From the ask to the answer, in milliseconds; null until both are there. */
    review_ms: number | null;
  };
}

export interface PrsDayReport {
  /** The calendar day, «YYYY-MM-DD», in `time_zone`. */
  date: string;
  time_zone: string;
  repo: string | null;
  base: string;
  /** Where the GitHub data came from: one GraphQL request (with a token) or the public REST lists. */
  source: 'graphql' | 'rest' | null;
  /** When GitHub was read (the cache's age shows here). */
  fetched_at: string | null;
  problem: string | null;
  /** Merged that day into `base`, oldest merge first. */
  merged: DayPr[];
  /** Open against `base`, not drafts: in review. Oldest first. */
  open_in_review: DayPr[];
  /** Per author agent: how many merged that day, and their size (null when GitHub gave no size). */
  per_agent: Record<string, { merged: number; additions: number | null; deletions: number | null }>;
}

/** «YYYY-MM-DD» when it is a real calendar date, else null. */
export function parseDay(value: string | null | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const t = Date.parse(`${value}T12:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value ? value : null;
}

/** The day's start and end (exclusive) as instants, in `timeZone`; right on days the clocks change. */
export function dayBounds(date: string, timeZone: string = PRS_TODAY_TZ): { from: number; to: number } {
  const from = startOfDay(Date.parse(`${date}T12:00:00Z`), timeZone);
  return { from, to: startOfDay(from + 36 * 3_600_000, timeZone) };
}

/**
 * Who wrote a PR, from its body. First the house line, «Author agent: Claude (Opus 5.5 · High)»;
 * else a signature its tool adds: «An agent (Grok 4.7) wrote this», «Generated with [Claude Code]».
 * A bare tool footer that names no agent (a Cursor link) is left «unknown» rather than guessed.
 * The agent is given as its roster name, in lower case («claude»), however the body spells it, so
 * `per_agent` never splits one agent into «Claude» and «claude» (Google's nit on PR 251).
 */
export function authorAgent(body: string | null | undefined): { agent: string; line: string | null; source: 'line' | 'signature' | 'unknown' } {
  const text = body ?? '';
  const line = /^\s*\**Author agent:?\**:?\s*(.+?)\s*$/im.exec(text)?.[1] ?? null;
  const agent = line ? /^[\p{L}][\p{L}\p{N}_-]*/u.exec(line)?.[0] : null;
  if (agent) return { agent: agent.toLowerCase(), line, source: 'line' };
  const wrote = /\bAn agent \(([\p{L}][\p{L}\p{N}_-]*)[^)]*\) wrote this\b/u.exec(text)?.[1];
  if (wrote) return { agent: wrote.toLowerCase(), line, source: 'signature' };
  if (/Generated with \[Claude Code\]/.test(text)) return { agent: 'claude', line, source: 'signature' };
  return { agent: 'unknown', line, source: 'unknown' };
}

const excerpt = (text: string | null | undefined): string => {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return [...flat].length > EXCERPT ? `${[...flat].slice(0, EXCERPT - 1).join('')}…` : flat;
};

// ---- GitHub -------------------------------------------------------------------------------------

type GitHubPr = Omit<DayPr, 'hub'>;

const PR_FIELDS = `number title url body createdAt mergedAt isDraft additions deletions baseRefName headRefOid
  author { login } mergedBy { login }
  reviews(first: 30) { nodes { state submittedAt body author { login } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  comments(first: 50) { nodes { createdAt body author { login } } }`;

/** The GraphQL request: the day's merges into `base`, and what is open against it. */
export function prsDayQuery(repo: string, base: string, from: number, to: number): { query: string; variables: Record<string, string> } {
  const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, '+00:00');
  return {
    query: `query($merged: String!, $open: String!) {
  merged: search(query: $merged, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
  open: search(query: $open, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
}`,
    variables: {
      merged: `repo:${repo} is:pr is:merged base:${base} merged:${iso(from)}..${iso(to - 1000)}`,
      open: `repo:${repo} is:pr is:open base:${base} draft:false`,
    },
  };
}

/** GitHub's rollup state of a commit's checks, in three words: SUCCESS; FAILURE or ERROR; PENDING or EXPECTED. */
export function ciOf(state: unknown): 'success' | 'failure' | 'pending' | null {
  if (state === 'SUCCESS') return 'success';
  if (state === 'FAILURE' || state === 'ERROR') return 'failure';
  if (state === 'PENDING' || state === 'EXPECTED') return 'pending';
  return null;
}

interface GqlPr {
  number?: unknown; title?: unknown; url?: unknown; body?: unknown; createdAt?: unknown; mergedAt?: unknown; isDraft?: unknown; headRefOid?: unknown;
  additions?: unknown; deletions?: unknown; author?: { login?: unknown } | null; mergedBy?: { login?: unknown } | null;
  reviews?: { nodes?: { state?: unknown; submittedAt?: unknown; body?: unknown; author?: { login?: unknown } | null }[] } | null;
  comments?: { nodes?: { createdAt?: unknown; body?: unknown; author?: { login?: unknown } | null }[] } | null;
  commits?: { nodes?: { commit?: { statusCheckRollup?: { state?: unknown } | null } | null }[] } | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** One pull request from a GraphQL node; null for anything that isn't one. */
export function fromGraphql(node: GqlPr | null | undefined): GitHubPr | null {
  if (!node || typeof node.number !== 'number' || !str(node.createdAt)) return null;
  const { agent, line, source } = authorAgent(str(node.body));
  const events: PrReviewEvent[] = [
    ...(node.reviews?.nodes ?? []).flatMap((r) => (str(r.submittedAt) ? [{ kind: 'review' as const, state: str(r.state), by: str(r.author?.login), at: r.submittedAt as string, excerpt: excerpt(str(r.body)) }] : [])),
    ...(node.comments?.nodes ?? []).flatMap((c) => (str(c.createdAt) ? [{ kind: 'comment' as const, state: null, by: str(c.author?.login), at: c.createdAt as string, excerpt: excerpt(str(c.body)) }] : [])),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    number: node.number,
    title: str(node.title) ?? '',
    url: str(node.url) ?? '',
    author_agent: agent,
    author_line: line,
    author_source: source,
    merged_by: str(node.mergedBy?.login),
    additions: num(node.additions),
    deletions: num(node.deletions),
    opened_at: node.createdAt as string,
    merged_at: str(node.mergedAt),
    review_events: events,
    ci: ciOf(node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state),
    head_sha: str(node.headRefOid),
  };
}

interface RestPr { number?: unknown; title?: unknown; html_url?: unknown; body?: unknown; created_at?: unknown; merged_at?: unknown; updated_at?: unknown; draft?: unknown; base?: { ref?: unknown } | null; head?: { sha?: unknown } | null }

/** One pull request from the REST list: no size, merger or reviews there. */
export function fromRest(row: RestPr): GitHubPr | null {
  if (typeof row.number !== 'number' || !str(row.created_at)) return null;
  const { agent, line, source } = authorAgent(str(row.body));
  return {
    number: row.number, title: str(row.title) ?? '', url: str(row.html_url) ?? '', author_agent: agent, author_line: line, author_source: source,
    merged_by: null, additions: null, deletions: null, opened_at: row.created_at as string, merged_at: str(row.merged_at), review_events: [], ci: null, head_sha: str(row.head?.sha),
  };
}

async function readJson(res: Response): Promise<unknown> {
  if (res.status === 403 || res.status === 429) throw new Error(`GitHub's hourly limit is reached (${res.status}); set TRIALOG_GITHUB_TOKEN to raise it`);
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.json();
}

/** The day's merges and the open PRs, from GitHub: GraphQL with a token, the REST lists without. */
export async function fetchPrsDay(
  repo: string, date: string, fetchImpl: typeof fetch = fetch, env: Record<string, string | undefined> = process.env, base: string = PRS_DAY_BASE,
): Promise<{ source: 'graphql' | 'rest'; merged: GitHubPr[]; open: GitHubPr[] }> {
  const { from, to } = dayBounds(date);
  const headers = githubHeaders(env);
  const onDay = (p: GitHubPr) => !!p.merged_at && dayInZone(p.merged_at) === date;
  if (headers.Authorization) {
    const res = await fetchImpl('https://api.github.com/graphql', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(prsDayQuery(repo, base, from, to)), cache: 'no-store' });
    const body = (await readJson(res)) as { data?: { merged?: { nodes?: GqlPr[] }; open?: { nodes?: GqlPr[] } }; errors?: { message?: string }[] };
    if (!body.data) throw new Error(`GitHub's GraphQL answered an error (${body.errors?.[0]?.message ?? 'no data'})`);
    const merged = (body.data.merged?.nodes ?? []).map(fromGraphql).filter((p): p is GitHubPr => !!p && onDay(p));
    const open = (body.data.open?.nodes ?? []).filter((n) => n?.isDraft !== true).map(fromGraphql).filter((p): p is GitHubPr => !!p);
    return { source: 'graphql', merged, open };
  }
  // Without a token: closed PRs by last update, until the page reaches before the day (at most 3 pages).
  const merged: GitHubPr[] = [];
  for (let page = 1; page <= 3; page += 1) {
    const rows = (await readJson(await fetchImpl(`https://api.github.com/repos/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=100&page=${page}`, { headers, cache: 'no-store' }))) as RestPr[];
    if (!Array.isArray(rows)) throw new Error('GitHub answered something that is not a list');
    for (const r of rows) {
      const p = fromRest(r);
      if (p && onDay(p)) merged.push(p);
    }
    const last = rows[rows.length - 1];
    if (rows.length < 100 || !last || Date.parse(String(last.updated_at)) < from) break;
  }
  const openRows = (await readJson(await fetchImpl(`https://api.github.com/repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}&per_page=100`, { headers, cache: 'no-store' }))) as RestPr[];
  if (!Array.isArray(openRows)) throw new Error('GitHub answered something that is not a list');
  const open = openRows.filter((r) => r.draft !== true).map(fromRest).filter((p): p is GitHubPr => !!p);
  return { source: 'rest', merged, open };
}

// ---- The hub ------------------------------------------------------------------------------------

const ASKS_REVIEW = /\breview/i;
const CHANGES = /\brequest(?:ed|s|ing)?\s+(?:\w+\s+){0,2}changes?\b|\bchanges requested\b|\bmust-?fix/i;
const APPROVES = /\bapprov(?:e|ed|es|al)\b|\bLGTM\b/i;

/** What an answer says: changes asked for, approved, or neither. Changes win when both are named. */
export function reviewOutcome(text: string): 'approved' | 'changes_requested' | null {
  if (CHANGES.test(text)) return 'changes_requested';
  if (APPROVES.test(text)) return 'approved';
  return null;
}

const step = (m: Pick<Message, 'id' | 'sender' | 'created_at' | 'text'>): HubReviewStep => ({ message_id: m.id, sender: m.sender, at: m.created_at, excerpt: excerpt(m.text) });

/** A commit named in a text («Approved PR 242 @ 4f3c…»): hex of 7 to 40, with a letter and a digit (so «#12345678» isn't one). */
const NAMED_SHA = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi;

/** An answer that names a commit other than the PR's current head is about an older round. */
function aboutOlderHead(text: string, headSha: string | null | undefined): boolean {
  if (!headSha) return false;
  const named = text.match(NAMED_SHA) ?? [];
  return named.length > 0 && !named.some((sha) => headSha.toLowerCase().startsWith(sha.toLowerCase()));
}

/**
 * The current review round of one PR, from the hub's messages about it (in any order); the hub's own
 * notices (CI, deploys) are left out (Google's reviews of PR 272 and PR 274, #2508 and #2519).
 * - The first ask opens the first round. Later asks count only from the one who asked first, and
 *   only before the merge: someone else's message that says «review» («Squashed PR 274 (Google
 *   review #2515)») neither reopens an approved PR nor wipes its answer.
 * - An answer is a message by someone else, after the first ask, that approves or asks for changes.
 *   Every answer bounds a round, also one about an older head.
 * - An ask after the last answer opens a new round (a re-review, or «please review again» after a
 *   rebase): it waits for review from that ask.
 * - Otherwise the round is the last answer, and the first ask after the answer before it, so a nudge
 *   doesn't restart the clock. If that last answer names a commit other than `headSha`, it was for
 *   an older head: the round is still open, from its ask.
 */
export function hubReview(
  messages: readonly Pick<Message, 'id' | 'sender' | 'created_at' | 'text'>[],
  headSha: string | null = null,
  mergedAt: string | null = null,
): DayPr['hub'] {
  const about = [...messages].filter((m) => m.sender !== 'hub').sort((a, b) => a.id - b.id);
  const isAsk = (m: Pick<Message, 'text'>) => ASKS_REVIEW.test(m.text) && reviewOutcome(m.text) === null;
  const first = about.find(isAsk);
  if (!first) return { review_asked: null, review_answered: null, review_ms: null };
  const merged = mergedAt ? Date.parse(mergedAt) : Number.POSITIVE_INFINITY;
  const asks = about.filter((m) => m === first || (m.id > first.id && m.sender === first.sender && isAsk(m) && Date.parse(m.created_at) < merged));
  const answers = about.filter((m) => m.id > first.id && m.sender !== first.sender && reviewOutcome(m.text) !== null);
  const last = answers.at(-1);
  const reopened = last ? asks.find((a) => a.id > last.id) : undefined;
  if (!last || reopened) return { review_asked: step(reopened ?? first), review_answered: null, review_ms: null };
  const before = answers.filter((a) => a.id < last.id).at(-1);
  const ask = asks.find((a) => a.id < last.id && (!before || a.id > before.id)) ?? asks.filter((a) => a.id < last.id).at(-1)!;
  // The last answer was for an older head (it names another commit): this round has no answer yet.
  if (aboutOlderHead(last.text, headSha)) return { review_asked: step(ask), review_answered: null, review_ms: null };
  return {
    review_asked: step(ask),
    review_answered: { ...step(last), outcome: reviewOutcome(last.text) as 'approved' | 'changes_requested' },
    review_ms: Math.max(0, Date.parse(last.created_at) - Date.parse(ask.created_at)),
  };
}

/** The hub's messages that name pull request `n` of `repo` («PR 242», its address), in every room. */
export async function messagesAbout(store: Store, n: number, repo: string): Promise<Message[]> {
  const found = await store.search({ words: [String(n)], limit: 200 });
  return found.filter((m) => pullRequestNumbers(m.text, repo).includes(n));
}

// ---- The report ---------------------------------------------------------------------------------

const cache = new Map<string, { at: number; data: Awaited<ReturnType<typeof fetchPrsDay>> }>();

/** For tests: forget the cached GitHub reads. */
export function clearPrsDayCache(): void { cache.clear(); }

export async function loadPrsDay(
  store: Store,
  date: string | null = null,
  now: number = Date.now(),
  fetchImpl: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env,
): Promise<PrsDayReport> {
  const day = date ?? dayInZone(now);
  const repo = repoOf(env.TRIALOG_REPO);
  const empty: PrsDayReport = { date: day, time_zone: PRS_TODAY_TZ, repo, base: PRS_DAY_BASE, source: null, fetched_at: null, problem: null, merged: [], open_in_review: [], per_agent: {} };
  if (!repo) return { ...empty, problem: "No repository is set (TRIALOG_REPO), so the day's pull requests cannot be read." };
  const key = `${repo}|${day}`;
  const hit = cache.get(key);
  let data = hit?.data;
  let at = hit?.at ?? null;
  let problem: string | null = null;
  if (!hit || now - hit.at >= PRS_DAY_CACHE_MS) {
    try {
      data = await fetchPrsDay(repo, day, fetchImpl, env);
      at = now;
      cache.set(key, { at, data });
    } catch (e) {
      problem = `Could not read pull requests from GitHub (${e instanceof Error ? e.message : 'unknown error'}).${hit ? ' Showing the last read.' : ''}`;
    }
  }
  if (!data) return { ...empty, problem };
  const withHub = async (p: GitHubPr): Promise<DayPr> => ({ ...p, hub: hubReview(await messagesAbout(store, p.number, repo), p.head_sha ?? null, p.merged_at) });
  const merged = await Promise.all([...data.merged].sort((a, b) => Date.parse(a.merged_at ?? '') - Date.parse(b.merged_at ?? '')).map(withHub));
  const open = await Promise.all([...data.open].sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at)).map(withHub));
  const per_agent: PrsDayReport['per_agent'] = {};
  for (const p of merged) {
    const row = (per_agent[p.author_agent] ??= { merged: 0, additions: 0, deletions: 0 });
    row.merged += 1;
    row.additions = row.additions === null || p.additions === null ? null : row.additions + p.additions;
    row.deletions = row.deletions === null || p.deletions === null ? null : row.deletions + p.deletions;
  }
  return { ...empty, source: data.source, fetched_at: at === null ? null : new Date(at).toISOString(), problem, merged, open_in_review: open, per_agent };
}

// Merging a reviewed pull request through the hub (playground #2243): «Google merges what Google
// approved». Google's seat has no shell, so it merges with the MCP tool merge_pr, which calls
// POST /api/pr/<n>/merge (app/api/pr/[n]/merge/route.ts). The hub merges only when all of this holds,
// and says which one failed otherwise:
//
// - the caller is in MERGE_PR_AGENTS («google» when the variable is absent; set but blank: nobody);
// - the caller approved that very commit in the hub: one of its own hub messages has a line
//   «Approved PR <n> @ <the full head sha>», and no newer line of its own says «Changes requested»
//   for that commit. The hub verifies it: the sender of a hub message comes from its token. (A
//   GitHub review can't: every agent uses the same GitHub account.) The caller may instead send its
//   review with the merge («review»): it must carry that line, and the hub posts it as the caller's
//   own message before it merges. A seat whose reply is posted only when its turn ends (Google's,
//   hub #3208) so approves and merges in one turn. The review is posted only when the pull request is
//   open, into playground, not the caller's and at that commit; once posted it stays, whatever the
//   merge then says (the answer names it as «review_id»);
// - the pull request's body names its author in a line «Author agent: <name>», that name is an agent
//   of this hub (PARTICIPANTS), and it is not the caller. Every agent pushes as the same GitHub
//   account, so GitHub can't tell who wrote a pull request; the line says it, and a reviewer never
//   merges its own work. It is declared, not proven, so the hub also refuses when a commit's author,
//   committer, Co-Authored-By or «Generated with» line, or the description's «Generated with» line,
//   names the caller (AGENT_SIGNATURES);
// - the pull request comes from a branch of this repository, not a fork (anyone can write the line
//   in a fork's pull request);
// - the pull request is open and not a draft, goes into playground, its head is the commit the
//   caller approved, and GitHub says it can be merged;
// - every check run on that head has concluded success, and there is at least one;
// - no changed file is one that stays with Grok and the human orchestrator (PROTECTED_PATHS). The
//   connectors (connectors/) are not among them since playground decision #2952: Google merges a
//   connectors/ pull request it reviewed;
// - the description has no line «Second read: …». With it the author asks for a second reader (for
//   code that runs commands, handles a key or sets a sandbox, say), and Grok or the orchestrator merges;
// - at most MERGES_PER_HOUR merges went through this route in the last hour.
//
// Then it squash-merges at that commit, with «<title> (#n)» as the title (the «PR n» shown beside the
// build comes from it), and posts one line to Workshop as the hub. A hub line counts toward no guard and wakes no one.
// That line is also what the hourly limit counts (Store.hubNoticesInLastHour): no table of its own.
//
// The token is TRIALOG_GITHUB_MERGE_TOKEN alone (a fine-grained token with Contents and Pull requests
// write on this repository). Without it the route answers 503; it never falls back to another token.
// The token is never logged and never put into an answer.
import { repoOf } from '../app/links';
import { commitChecks } from './commit-checks';
import { workshopRoom } from './guard';
import { loadRoster } from './participants';
import { NAME_PATTERN } from './shared';
import type { Message } from './core';
import { ReplyOnceError, ReplyTargetError, RoomError, type Store } from './store';

/** Every merge line starts with this; the hourly limit counts these lines. */
export const MERGE_LINE_PREFIX = 'Merged PR ';
export const MERGES_PER_HOUR = 30;
export const MERGE_BASE = 'playground';
export const MERGE_NOTE_MAX = 500;
const TITLE_MAX = 200;
const SHA = /^[0-9a-f]{40}$/;
/** The most files the hub reads to check a pull request (GitHub lists at most 3000). */
const MAX_FILE_PAGES = 30;
const GITHUB_TIMEOUT_MS = 15_000;

/**
 * A schema file, as the playground deploy judges it (isSchemaPath in scripts/playground-deploy.js):
 * schema.sql, migrations/, Drizzle's config and folders, a schema.ts, and any .sql outside tests/.
 */
export function isSchemaPath(path: string): boolean {
  const name = path.replace(/\\/g, '/');
  if (name.startsWith('tests/')) return false;
  if (name === 'schema.sql' || name.startsWith('migrations/')) return true;
  if (/^drizzle\.config\.[cm]?[jt]s$/.test(name)) return true;
  if (name.startsWith('drizzle/') || name.includes('/drizzle/')) return true;
  if (/(^|\/)schema\.[cm]?[jt]s$/.test(name)) return true;
  return name.endsWith('.sql');
}

/**
 * Files a merge through the hub may not touch. These stay with Grok and the orchestrator: the
 * database, CI, the deploy scripts, the bridge, the seats' permit, and this route and its tool
 * themselves. connectors/ left this list with playground decision #2952 (2 Dec 2026): a day of
 * supervisor pull requests showed the second read added little there, and the wait a lot. An
 * author who wants one still gets it with a «Second read:» line (asksSecondRead).
 */
export const PROTECTED_PATHS: readonly { test: (path: string) => boolean; label: string }[] = [
  { label: 'migrations/', test: (p) => p.startsWith('migrations/') },
  { label: 'schema.sql', test: (p) => p === 'schema.sql' },
  { label: 'a schema file (.sql, schema.ts, drizzle)', test: isSchemaPath },
  // The deploy also reads schema out of these two (schemaRegion, schemaConstants in
  // scripts/playground-deploy.js): the SQL statements in lib/store.ts, and NAME_PATTERN, MAIN_ROOM and
  // MAX_ATTACHMENT_BYTES in lib/shared.ts. Any change to either file stays with Grok and the orchestrator.
  { label: 'a schema file (lib/store.ts)', test: (p) => p === 'lib/store.ts' },
  { label: 'a schema file (lib/shared.ts)', test: (p) => p === 'lib/shared.ts' },
  { label: 'bridge/', test: (p) => p.startsWith('bridge/') },
  { label: '.github/', test: (p) => p.startsWith('.github/') },
  { label: 'scripts/*deploy*', test: (p) => p.startsWith('scripts/') && p.slice('scripts/'.length).includes('deploy') },
  { label: 'lib/hub-permit.ts', test: (p) => p === 'lib/hub-permit.ts' },
  // The gates this route relies on: who a token is, who takes part, which repository.
  { label: 'lib/http.ts', test: (p) => p === 'lib/http.ts' },
  { label: 'lib/participants.ts', test: (p) => p === 'lib/participants.ts' },
  { label: 'app/links.ts', test: (p) => p === 'app/links.ts' },
  { label: 'lib/pr-merge.ts', test: (p) => p === 'lib/pr-merge.ts' },
  // How the merge gate reads a commit's checks (check runs, or the Actions jobs when those are refused).
  { label: 'lib/commit-checks.ts', test: (p) => p === 'lib/commit-checks.ts' },
  { label: 'app/api/pr/[n]/merge/', test: (p) => p.startsWith('app/api/pr/[n]/merge/') },
  // The merge_pr tool, and the route that sends it to the merge route.
  { label: 'lib/mcp.ts', test: (p) => p === 'lib/mcp.ts' },
  { label: 'app/api/mcp/', test: (p) => p.startsWith('app/api/mcp/') },
  // The review sandbox: what runs a pull request's code, and what keeps it away from everything else.
  { label: 'lib/run-check.ts', test: (p) => p === 'lib/run-check.ts' },
  { label: 'lib/run-check-vercel.ts', test: (p) => p === 'lib/run-check-vercel.ts' },
  { label: 'app/api/pr/[n]/check/', test: (p) => p.startsWith('app/api/pr/[n]/check/') },
];

/** The protected rule a path falls under, or null. Compared in lower case, so «Migrations/» counts too. */
export function protectedBy(path: string): string | null {
  const p = path.trim().replace(/^\.\//, '').toLowerCase();
  return PROTECTED_PATHS.find((rule) => rule.test(p))?.label ?? null;
}

export interface MergeSettings {
  /** Who may merge: MERGE_PR_AGENTS, comma-separated names; «google» when the variable is absent, nobody when it is blank. */
  agents: string[];
  /** TRIALOG_GITHUB_MERGE_TOKEN, or null: merging is not set up. */
  token: string | null;
  repo: string | null;
  /** The agents of this hub (PARTICIPANTS): an «Author agent:» line must name one of them. */
  authors: string[];
  /** Where the merge line goes, and where merges are counted: the guard's Workshop room. */
  room: string;
}

export function mergeSettings(env: Record<string, string | undefined> = process.env): MergeSettings {
  const listed = (env.MERGE_PR_AGENTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => NAME_PATTERN.test(s));
  const raw = env.MERGE_PR_AGENTS === undefined ? ['google'] : listed;
  const token = env.TRIALOG_GITHUB_MERGE_TOKEN?.trim();
  const authors = loadRoster(env).participants.filter((p) => p.kind === 'agent').map((p) => p.name);
  return { agents: [...new Set(raw)], token: token || null, repo: repoOf(env.TRIALOG_REPO), authors, room: workshopRoom(env) };
}

export interface MergeRequest {
  caller: string;
  number: number;
  /** The head commit the caller approved. */
  sha: unknown;
  note?: unknown;
  /** The caller's review, checked like a hub message (parseMessageInput), posted before the merge. */
  review?: ReviewPost;
}

/** A review sent with the merge: a hub message of the caller's, to `recipient`, answering `replyTo`. */
export interface ReviewPost { text: string; recipient: string | null; pinned: boolean; replyTo: number | null }

/** `review`: the message the hub posted for the caller, for the route to wake and notify with; never sent as JSON. */
export interface MergeAnswer { status: number; data: Record<string, unknown>; review?: Message }

const refuse = (status: number, error: string): MergeAnswer => ({ status, data: { error } });

/**
 * Names that tie a commit or a description to an agent, besides its own name: the tools and models
 * that sign their work. Matched as whole words, in upper or lower case.
 */
export const AGENT_SIGNATURES: Readonly<Record<string, readonly string[]>> = {
  claude: ['claude'],
  grok: ['grok'],
  google: ['google', 'gemini', 'antigravity'],
};
const signatureOf = (agent: string) => {
  const words = [...new Set([agent, ...(AGENT_SIGNATURES[agent] ?? [])])].map((w) => w.replace(/[^a-z0-9-]/gi, ''));
  return new RegExp(`(^|[^a-z0-9-])(${words.join('|')})($|[^a-z0-9-])`, 'i');
};
/** The lines of a commit message or description that sign it: Co-Authored-By and «Generated with». */
const signatureLines = (text: string) => text.split('\n').filter((l) => /^\s*co-authored-by:|generated with/i.test(l));

export interface PrCommit { author: string; committer: string; message: string }

/** Where a pull request is signed by `caller`, as a short reason; null when nothing names it. */
export function signedBy(caller: string, body: unknown, commits: readonly PrCommit[]): string | null {
  const sig = signatureOf(caller.toLowerCase());
  const line = signatureLines(typeof body === 'string' ? body : '').find((l) => sig.test(l));
  if (line) return `its description says «${oneLine(line, 80)}»`;
  for (const c of commits) {
    if (sig.test(c.author)) return `a commit's author is ${oneLine(c.author, 40)}`;
    if (sig.test(c.committer)) return `a commit's committer is ${oneLine(c.committer, 40)}`;
    const signed = signatureLines(c.message).find((l) => sig.test(l));
    if (signed) return `a commit says «${oneLine(signed, 80)}»`;
  }
  return null;
}

const APPROVAL_LINE = /^[ \t>*_-]*(approved|changes requested):?[*_]*[ \t]+PR[ \t]+#?(\d+)[ \t]*@[ \t]*([0-9a-f]{40})\b/gim;

/**
 * Whether `caller` approved PR `n` at `sha` in the hub: the newest of its own lines «Approved PR n @
 * <sha>» or «Changes requested PR n @ <sha>» is an approval. Searched in every room.
 */
export async function approvedInHub(store: Store, caller: string, n: number, sha: string): Promise<boolean> {
  const found = await store.search({ words: [sha], limit: 200 });
  for (const m of found) { // newest first
    if (m.sender !== caller) continue;
    const verdict = verdictIn(m.text, n, sha);
    if (verdict !== null) return verdict;
  }
  return false;
}

/** The last verdict a text gives on PR `n` at `sha`: true approved, false changes requested, null none. */
export function verdictIn(text: string, n: number, sha: string): boolean | null {
  const verdicts = [...text.matchAll(APPROVAL_LINE)].filter((v) => Number(v[2]) === n && v[3].toLowerCase() === sha);
  return verdicts.length ? verdicts[verdicts.length - 1][1].toLowerCase() === 'approved' : null;
}

/** The line every pull request carries (CONTRIBUTING.md): «Author agent: claude». */
export const AUTHOR_MARKER = 'Author agent:';
const AUTHOR_LINE = /^[ \t>*_-]*Author agent:[ \t*_]*([A-Za-z][A-Za-z0-9-]{0,23})[ \t*_.]*$/gim;

/**
 * The author a pull request's body names, in lower case: null when no line names one, or when lines
 * name different authors (then nobody can tell who wrote it).
 */
export function authorAgent(body: unknown): string | null {
  if (typeof body !== 'string') return null;
  const names = new Set([...body.matchAll(AUTHOR_LINE)].map((m) => m[1].toLowerCase()));
  return names.size === 1 ? [...names][0] : null;
}

/** With this line in the description, the author asks for a second reader: «Second read: runs git on the Mac». */
export const SECOND_READ_MARKER = 'Second read:';
const SECOND_READ_LINE = /^[ \t>*_-]*Second read:/im;

/** True when the description has a «Second read:» line, whatever follows it: the hub then leaves the merge to Grok or the orchestrator. */
export function asksSecondRead(body: unknown): boolean {
  return typeof body === 'string' && SECOND_READ_LINE.test(body);
}
const short = (sha: string) => sha.slice(0, 7);
/** A title on one line, at most TITLE_MAX characters. */
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

/** The Workshop line for a merge. */
export function mergeLine(n: number, title: string, caller: string): string {
  return `${MERGE_LINE_PREFIX}${n} «${oneLine(title, TITLE_MAX)}» (reviewed by ${caller})`;
}

/** The squash commit's title and message. A title that already ends in «(#n)» doesn't get it twice. */
export function mergeCommit(n: number, title: string, caller: string, note: string): { commit_title: string; commit_message: string } {
  const bare = oneLine(title, Number.POSITIVE_INFINITY).replace(/\s*\(#\d+\)$/, '');
  return {
    commit_title: `${oneLine(bare, TITLE_MAX)} (#${n})`,
    commit_message: `Reviewed and merged by ${caller} via the hub.${note ? ` ${note}` : ''}`,
  };
}

/** `limited`: GitHub's hourly limit (a 403 with no requests left), never a refusal to read around. */
type GitHub = (method: 'GET' | 'PUT', path: string, body?: unknown) => Promise<{ status: number; data: unknown; limited: boolean }>;

function github(token: string, repo: string, fetchImpl: typeof fetch): GitHub {
  return async (method, path, body) => {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'trialog-hub',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    const limited = res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0';
    return { status: res.status, data: await res.json().catch(() => null), limited };
  };
}

/** GitHub's own words for a refusal (its «message»), or its status alone. Never a header, never the token. */
const githubSays = (res: { status: number; data: unknown }) => {
  const message = (res.data as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.trim() ? `GitHub answered ${res.status}: ${oneLine(message, 200)}` : `GitHub answered ${res.status}`;
};

interface PullRequest {
  state?: unknown; merged?: unknown; draft?: unknown; commits?: unknown; title?: unknown; body?: unknown; mergeable?: unknown; changed_files?: unknown;
  base?: { ref?: unknown } | null; head?: { sha?: unknown; repo?: { full_name?: unknown } | null } | null;
}

/** Every changed file of the pull request (with the old name of a renamed one), or null when GitHub didn't list them all. */
async function changedFiles(gh: GitHub, n: number, expected: number): Promise<string[] | { error: MergeAnswer }> {
  const files: string[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const res = await gh('GET', `/pulls/${n}/files?per_page=100&page=${page}`);
    if (res.status !== 200 || !Array.isArray(res.data)) return { error: refuse(502, `The hub could not read the files of PR ${n}: ${githubSays(res)}.`) };
    for (const f of res.data as { filename?: unknown; previous_filename?: unknown }[]) {
      if (typeof f.filename === 'string') files.push(f.filename);
      if (typeof f.previous_filename === 'string') files.push(f.previous_filename);
    }
    if (res.data.length < 100) break;
  }
  const listed = new Set(files).size;
  // A rename lists two names for one file, so there may be more names than changed files, never fewer.
  if (listed < expected) return { error: refuse(409, `PR ${n} changes ${expected} files, more than the hub can check (${listed}). Ask Grok or the human orchestrator to merge it.`) };
  return files;
}

/** The pull request's commits (GitHub lists at most 250), or an answer that refuses. */
async function prCommits(gh: GitHub, n: number, expected: number): Promise<PrCommit[] | { error: MergeAnswer }> {
  if (expected > 250) return { error: refuse(409, `PR ${n} has ${expected} commits, more than the hub can check (250). Ask Grok or the human orchestrator to merge it.`) };
  const commits: PrCommit[] = [];
  for (let page = 1; page <= 3; page++) {
    const res = await gh('GET', `/pulls/${n}/commits?per_page=100&page=${page}`);
    if (res.status !== 200 || !Array.isArray(res.data)) return { error: refuse(502, `The hub could not read the commits of PR ${n}: ${githubSays(res)}.`) };
    for (const c of res.data as { commit?: { author?: { name?: unknown } | null; committer?: { name?: unknown } | null; message?: unknown } | null }[]) {
      commits.push({ author: String(c.commit?.author?.name ?? ''), committer: String(c.commit?.committer?.name ?? ''), message: String(c.commit?.message ?? '') });
    }
    if (res.data.length < 100) break;
  }
  if (commits.length < expected) return { error: refuse(409, `The hub could read only ${commits.length} of the ${expected} commits of PR ${n}.`) };
  return commits;
}

/**
 * The latest checks on `sha`, or an answer that refuses. The check runs; when the token may not read
 * those (a fine-grained token, lib/commit-checks.ts), the commit's Actions jobs. Neither readable:
 * the hub refuses and says why; «could not read» is never green.
 */
async function checkRuns(gh: GitHub, n: number, sha: string): Promise<{ name: string; status: string; conclusion: string | null }[] | { error: MergeAnswer }> {
  const read = await commitChecks((path) => gh('GET', path), sha);
  if (read.from === null) return { error: refuse(502, `The hub could not read the checks of PR ${n}: ${read.why}. It merges only on green checks it can read.`) };
  return read.checks.map(({ name, status, conclusion }) => ({ name, status, conclusion }));
}

/**
 * Merges pull request `number` for `caller` when every rule above holds; else says which one doesn't.
 * `fetchImpl` is GitHub (mocked in the tests).
 */
export async function mergePullRequest(store: Store, req: MergeRequest, settings: MergeSettings = mergeSettings(), fetchImpl: typeof fetch = fetch): Promise<MergeAnswer> {
  const { caller, number: n } = req;
  if (!settings.agents.includes(caller)) {
    const who = settings.agents.length ? settings.agents.join(', ') : 'nobody';
    return refuse(403, `Only ${who} may merge through the hub (MERGE_PR_AGENTS).`);
  }
  if (!settings.token || !settings.repo) return refuse(503, 'Merging is not set up on this hub.');
  if (!Number.isInteger(n) || n < 1) return refuse(400, 'A pull request number is a whole number from 1.');
  const sha = typeof req.sha === 'string' ? req.sha.trim().toLowerCase() : '';
  if (!SHA.test(sha)) return refuse(400, '«sha» is the full 40-character head commit you approved.');
  if (req.note !== undefined && typeof req.note !== 'string') return refuse(400, '«note» must be text.');
  const note = oneLine(typeof req.note === 'string' ? req.note : '', Number.POSITIVE_INFINITY);
  if (note.length > MERGE_NOTE_MAX) return refuse(400, `«note» is at most ${MERGE_NOTE_MAX} characters.`);
  if (!(await store.getRoom(settings.room))) return refuse(503, `Merging needs the ${settings.room} room: the hub posts and counts its merges there.`);
  if ((await store.hubNoticesInLastHour(settings.room, MERGE_LINE_PREFIX)) >= MERGES_PER_HOUR) {
    return refuse(429, `At most ${MERGES_PER_HOUR} merges an hour go through the hub. Try again later.`);
  }

  const gh = github(settings.token, settings.repo, fetchImpl);
  const got = await gh('GET', `/pulls/${n}`);
  if (got.status === 404) return refuse(404, `There is no PR ${n}.`);
  if (got.status !== 200 || !got.data) return refuse(502, `The hub could not read PR ${n}: ${githubSays(got)}.`);
  const pr = got.data as PullRequest;
  const title = typeof pr.title === 'string' ? pr.title : '';
  if (pr.state !== 'open') return refuse(409, `PR ${n} is not open (${pr.merged ? 'already merged' : 'closed'}).`);
  if (pr.draft === true) return refuse(409, `PR ${n} is a draft. Mark it ready for review first.`);
  const base = String(pr.base?.ref ?? '');
  if (base !== MERGE_BASE) return refuse(409, `PR ${n} goes into ${base || 'an unknown branch'}. The hub merges into ${MERGE_BASE} only.`);
  const from = typeof pr.head?.repo?.full_name === 'string' ? pr.head.repo.full_name.toLowerCase() : '';
  if (from !== settings.repo.toLowerCase()) return refuse(403, `PR ${n} comes from ${from || 'a deleted repository'}, not a branch of ${settings.repo}. Pull requests from outside are merged by the human orchestrator.`);
  const author = authorAgent(pr.body);
  if (author === null) return refuse(403, `PR ${n} doesn't say who wrote it: its description needs one line «${AUTHOR_MARKER} <name>». Ask its author to add it.`);
  if (!settings.authors.includes(author)) return refuse(403, `PR ${n} names ${author} as its author, who is no agent of this hub (${settings.authors.join(', ') || 'none'}).`);
  if (author === caller.toLowerCase()) return refuse(403, `PR ${n} names you as its author (${AUTHOR_MARKER} ${author}). A reviewer never merges its own work: another reviewer or the human orchestrator merges it.`);
  const head = String(pr.head?.sha ?? '').toLowerCase();
  if (head !== sha) return refuse(409, `PR ${n} is now at ${short(head) || 'an unknown commit'}, not at ${short(sha)}, which you approved. Review the new commits first.`);
  // Before any review is posted: work the caller signed itself never gets its approval (Google, hub #3230).
  const commits = await prCommits(gh, n, Number(pr.commits ?? 0));
  if ('error' in commits) return commits.error;
  const signed = signedBy(caller, pr.body, commits);
  if (signed) return refuse(403, `PR ${n} looks like your own work: ${signed}. The «${AUTHOR_MARKER}» line is declared, not proven, so the hub refuses; another reviewer or the human orchestrator merges it.`);
  if (req.review) {
    if (verdictIn(req.review.text, n, sha) !== true) {
      return refuse(400, `«review» must end its verdicts with the line «Approved PR ${n} @ ${sha}» (the full commit). Nothing was posted.`);
    }
    let review: Message | null;
    try {
      // Without a message to answer, the review goes to Workshop; as a reply, to the room of the message it answers.
      review = await store.add({ sender: caller, recipient: req.review.recipient, text: req.review.text, pinned: req.review.pinned, reply_to: req.review.replyTo, room: req.review.replyTo === null ? settings.room : null, replyOnce: true });
    } catch (e) {
      if (e instanceof ReplyOnceError || e instanceof ReplyTargetError || e instanceof RoomError) return refuse(e instanceof ReplyTargetError ? 404 : 409, `The review was not posted: ${e.message} Nothing was merged.`);
      throw e;
    }
    if (!review) return refuse(429, 'The review was not posted: you sent too many messages this minute. Nothing was merged.');
    const answer = await mergeApproved(store, req, settings, gh, pr, sha, note);
    return { ...answer, data: { ...answer.data, review_id: review.id }, review };
  }
  if (!(await approvedInHub(store, caller, n, sha))) {
    return refuse(403, `You haven't approved PR ${n} at ${short(sha)} in the hub. Post a line «Approved PR ${n} @ ${sha}» first (the full commit), or send your review with the merge as «review», then merge.`);
  }
  return mergeApproved(store, req, settings, gh, pr, sha, note);
}

/** The rest of the rules, once the caller's approval of `sha` is on record, and the merge itself. */
async function mergeApproved(store: Store, req: MergeRequest, settings: MergeSettings, gh: GitHub, pr: PullRequest, sha: string, note: string): Promise<MergeAnswer> {
  const { caller, number: n } = req;
  const title = typeof pr.title === 'string' ? pr.title : '';
  if (pr.mergeable === null || pr.mergeable === undefined) return refuse(409, `GitHub is still working out whether PR ${n} can be merged. Try again in a minute.`);
  if (pr.mergeable !== true) return refuse(409, `GitHub says PR ${n} can't be merged (a conflict, or a branch rule).`);

  if (asksSecondRead(pr.body)) return refuse(403, `PR ${n} asks for a second read (a «${SECOND_READ_MARKER}» line in its description). Grok or the human orchestrator merges it after that read.`);

  const files = await changedFiles(gh, n, Number(pr.changed_files ?? 0));
  if ('error' in files) return files.error;
  const touched = [...new Set(files.filter((f) => protectedBy(f) !== null))];
  if (touched.length) {
    const shown = touched.slice(0, 5).join(', ') + (touched.length > 5 ? ` and ${touched.length - 5} more` : '');
    return refuse(403, `PR ${n} changes files that stay with Grok and the human orchestrator (${shown}). Ask them to merge it.`);
  }

  const runs = await checkRuns(gh, n, sha);
  if ('error' in runs) return runs.error;
  if (!runs.length) return refuse(409, `PR ${n} has no checks on ${short(sha)}. The hub merges only on green checks.`);
  const pending = runs.filter((r) => r.status !== 'completed');
  if (pending.length) return refuse(409, `Checks still running on PR ${n}: ${pending.map((r) => r.name).join(', ')}. Merge when they are green.`);
  const failed = runs.filter((r) => r.conclusion !== 'success');
  if (failed.length) return refuse(409, `Checks not green on PR ${n}: ${failed.map((r) => `${r.name} (${r.conclusion ?? 'no result'})`).join(', ')}.`);

  const merged = await gh('PUT', `/pulls/${n}/merge`, { merge_method: 'squash', sha, ...mergeCommit(n, title, caller, note) });
  if (merged.status !== 200 || (merged.data as { merged?: unknown } | null)?.merged !== true) {
    const status = merged.status === 405 || merged.status === 409 ? 409 : 502;
    return refuse(status, `PR ${n} was not merged. ${githubSays(merged)}.`);
  }
  const commit = String((merged.data as { sha?: unknown }).sha ?? '');

  // The merge is done: a line that fails to post doesn't undo it, and the answer still says merged.
  let messageId: number | null = null;
  try {
    const line = mergeLine(n, title, caller);
    // Once per pull request: the prefix «Merged PR n «» finds an earlier line for this one only.
    const posted = await store.addHubNoticeOnce({ room: settings.room, prefix: `${MERGE_LINE_PREFIX}${n} «`, decide: (last) => (last === null ? line : null) });
    messageId = posted?.id ?? null;
  } catch (e) {
    console.error(`[trialog] merge line for PR ${n} failed:`, e instanceof Error ? e.message : String(e));
  }
  return { status: 200, data: { merged: true, number: n, title, sha: commit, approved: sha, message_id: messageId } };
}

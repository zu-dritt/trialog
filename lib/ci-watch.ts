// Events become cards, step 2: the hub finds red CI checks on open pull requests by itself, so
// nobody has to remember to report them (lib/events.ts is step 1, the same notice). It reads the
// public GitHub API for TRIALOG_REPO: the open pull requests into the streak's branch (default
// «playground»), then the check runs of each one's head commit. Every completed check that failed
// or timed out becomes the notice «❌ CI red on PR 231 · <check> · abc1234: <run link>», once per
// pull request, check and commit (Store.addHubNoticeOnce), exactly as if someone had reported it.
//
// It costs few requests: at most one look every five minutes per server instance, and a commit
// whose checks have all finished is remembered, so its checks aren't asked for again. Without a
// token GitHub allows 60 requests an hour; TRIALOG_GITHUB_TOKEN (optional, read-only) lifts that.
// Like the deploy notice, it runs in the background on a participant's request (lib/http.ts), so
// no request waits for it and none fails because of it.
//
// Step 5, «deploy_failed»: the same round also looks at the newest run of the Playground deploy
// workflow (.github/workflows/playground-deploy.yml). A failed one becomes «🚨 Playground deploy
// failed · run 123 · abc1234 · step «Deploy»: <run link>», once per run. One more request a round,
// and one for the run's jobs only when a failed run is new.
//
// Settings: on when TRIALOG_REPO is set and the hub runs on Vercel (VERCEL=1); CI_WATCH=off turns
// it off, CI_WATCH=on turns it on elsewhere. Nothing new is stored, no secret is needed.
import { waitUntil } from '@vercel/functions';
import { repoOf } from '../app/links';
import { commitChecks } from './commit-checks';
import { inRepo, parseEvent, postEvent, type CiFailedEvent } from './events';
import { workshopRoom } from './guard';
import { githubHeaders, streakBase } from './streak';
import type { Message } from './core';
import type { Store } from './store';

export const CI_WATCH_EVERY_MS = 5 * 60_000;
/** At most this many open pull requests are looked at per round (the most recently updated). */
export const CI_WATCH_MAX_PRS = 30;
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

export interface CiWatchSettings { on: boolean; repo: string | null; base: string; room: string }

export function ciWatchSettings(env: Record<string, string | undefined> = process.env): CiWatchSettings {
  const flag = env.CI_WATCH?.trim().toLowerCase();
  const repo = repoOf(env.TRIALOG_REPO);
  const on = repo !== null && flag !== 'off' && (flag === 'on' || env.VERCEL === '1');
  return { on, repo, base: streakBase(env), room: workshopRoom(env) };
}

type Pull = { number: number; sha: string };
type Run = { name: string; status: string; conclusion: string | null; html_url: string };

/** What a commit's checks said, once they had all finished: the red ones. Kept per instance. */
const settled = new Map<string, Run[]>();
const SETTLED_MAX = 500;

async function getJson(url: string, fetchImpl: typeof fetch, headers: Record<string, string>): Promise<unknown> {
  const res = await fetchImpl(url, { headers, cache: 'no-store' });
  if (res.status === 403 || res.status === 429) throw new Error(`GitHub's hourly limit is reached (${res.status})`);
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.json();
}

/** The open pull requests into `base`, newest update first, with their head commits. */
export async function openPulls(repo: string, base: string, fetchImpl: typeof fetch = fetch, headers = githubHeaders()): Promise<Pull[]> {
  const rows = await getJson(`https://api.github.com/repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=${CI_WATCH_MAX_PRS}`, fetchImpl, headers);
  if (!Array.isArray(rows)) throw new Error('GitHub answered something that is not a list');
  return (rows as { number?: unknown; head?: { sha?: unknown } | null }[])
    .filter((r) => typeof r.number === 'number' && typeof r.head?.sha === 'string')
    .map((r) => ({ number: r.number as number, sha: r.head!.sha as string }));
}

/**
 * A commit's checks; null when some are still running, or none have started yet (a fresh push). The
 * check runs, or the commit's Actions jobs when the token may not read check runs (lib/commit-checks.ts).
 */
async function finishedRuns(repo: string, sha: string, fetchImpl: typeof fetch, headers: Record<string, string>): Promise<Run[] | null> {
  const read = await commitChecks(async (path) => {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, { headers, cache: 'no-store' });
    if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) throw new Error(`GitHub's hourly limit is reached (${res.status})`);
    return { status: res.status, data: await res.json().catch(() => null) };
  }, sha);
  if (read.from === null) throw new Error(`the checks of ${sha.slice(0, 7)} could not be read: ${read.why}`);
  const clean = read.checks.flatMap((r): Run[] => (r.url ? [{ name: r.name, status: r.status, conclusion: r.conclusion, html_url: r.url }] : []));
  // No runs yet is not «all finished»: right after a push GitHub lists none, and remembering that
  // would hide the checks that start a moment later.
  return clean.length === 0 || clean.some((r) => r.status !== 'completed') ? null : clean;
}

/**
 * The red checks on open pull requests into `base`, as events. Checks still running are left for a
 * later round (a red check among them is reported then); a check whose name or link doesn't pass
 * the same guards as POST /api/events is skipped.
 */
export async function findRedChecks(repo: string, base: string, fetchImpl: typeof fetch = fetch, headers = githubHeaders()): Promise<CiFailedEvent[]> {
  const events: CiFailedEvent[] = [];
  for (const pull of await openPulls(repo, base, fetchImpl, headers)) {
    let runs = settled.get(pull.sha);
    if (!runs) {
      const done = await finishedRuns(repo, pull.sha, fetchImpl, headers);
      if (!done) continue;
      runs = done.filter((r) => r.conclusion !== null && FAILED.has(r.conclusion));
      settled.set(pull.sha, runs);
      if (settled.size > SETTLED_MAX) settled.delete(settled.keys().next().value!);
    }
    for (const r of runs) {
      const parsed = parseEvent({ kind: 'ci_failed', pr: pull.number, sha: pull.sha, check: r.name, url: r.html_url }, repo);
      if (parsed.ok) events.push(parsed.event);
    }
  }
  return events;
}

/** Posts a notice for each red check not posted yet. The new notices. */
export async function postRedChecks(store: Store, events: readonly CiFailedEvent[], room: string): Promise<Message[]> {
  const posted: Message[] = [];
  for (const e of events) {
    const m = await postEvent(store, e, room);
    if (m) posted.push(m);
  }
  return posted;
}

/** The Playground deploy workflow, by its file name (GitHub accepts it in place of the workflow's id). */
export const DEPLOY_WORKFLOW = 'playground-deploy.yml';
export const DEPLOY_FAILED_PREFIX = '🚨 Playground deploy failed · run ';

export interface DeployFailedEvent { kind: 'deploy_failed'; run: number; sha: string; step: string | null; url: string }

// The same guards as a check's name in lib/events.ts: no Markdown, no brackets, no quotes.
const STEP = /^[A-Za-z0-9][A-Za-z0-9 ,.()_\-/]*$/;
const SHA = /^[0-9a-f]{40}$/;
/** Completed deploy runs already looked at, by run id: the failure found, or null. Kept per instance. */
const deployRuns = new Map<number, DeployFailedEvent | null>();

/**
 * The newest run of the Playground deploy workflow, as an event when it finished and failed; null
 * otherwise (none yet, still running, green, cancelled, or a field that doesn't pass the guards).
 * The failing step is the first failed step of the run's jobs. «sha» is the commit the run was
 * started on; a run started by hand with another SHA names that one in its own log, behind the link.
 */
export async function findFailedDeploy(repo: string, fetchImpl: typeof fetch = fetch, headers = githubHeaders()): Promise<DeployFailedEvent | null> {
  const api = `https://api.github.com/repos/${repo}/actions`;
  const body = (await getJson(`${api}/workflows/${DEPLOY_WORKFLOW}/runs?per_page=1`, fetchImpl, headers)) as { workflow_runs?: unknown };
  const run = (Array.isArray(body?.workflow_runs) ? body.workflow_runs[0] : undefined) as { id?: unknown; status?: unknown; conclusion?: unknown; head_sha?: unknown; html_url?: unknown } | undefined;
  if (!run || typeof run.id !== 'number' || !Number.isSafeInteger(run.id) || run.status !== 'completed') return null;
  if (deployRuns.has(run.id)) return deployRuns.get(run.id) ?? null;
  const remember = (e: DeployFailedEvent | null) => {
    deployRuns.set(run.id as number, e);
    if (deployRuns.size > SETTLED_MAX) deployRuns.delete(deployRuns.keys().next().value!);
    return e;
  };
  const sha = typeof run.head_sha === 'string' ? run.head_sha.toLowerCase() : '';
  const url = typeof run.html_url === 'string' ? run.html_url : '';
  if (typeof run.conclusion !== 'string' || !FAILED.has(run.conclusion) || !SHA.test(sha) || !inRepo(url, repo)) return remember(null);
  const jobs = (await getJson(`${api}/runs/${run.id}/jobs?per_page=30`, fetchImpl, headers)) as { jobs?: { steps?: { name?: unknown; conclusion?: unknown }[] }[] };
  const failed = (Array.isArray(jobs?.jobs) ? jobs.jobs : []).flatMap((j) => (Array.isArray(j.steps) ? j.steps : []))
    .find((st) => typeof st.conclusion === 'string' && FAILED.has(st.conclusion));
  const name = typeof failed?.name === 'string' ? failed.name : '';
  const step = name.length <= 80 && STEP.test(name) && !/\s{2,}|\s$/.test(name) ? name : null;
  return remember({ kind: 'deploy_failed', run: run.id, sha, step, url });
}

/** The part of the notice that names the run; the same run always gives the same head. */
export function deployFailedHead(e: Pick<DeployFailedEvent, 'run'>): string {
  return `${DEPLOY_FAILED_PREFIX}${e.run}`;
}

/** «🚨 Playground deploy failed · run 123 · abc1234 · step «Deploy»: <run link>». */
export function deployFailedText(e: DeployFailedEvent): string {
  return `${deployFailedHead(e)} · ${e.sha.slice(0, 7)}${e.step ? ` · step «${e.step}»` : ''}: ${e.url}`;
}

/** Posts the notice in `room` unless this run was already posted. The message, or null. */
export async function postFailedDeploy(store: Store, e: DeployFailedEvent, room: string): Promise<Message | null> {
  // The head is followed by « · », so «run 12» is never mistaken for «run 123».
  return store.addHubNoticeOnce({ room, prefix: `${deployFailedHead(e)} · `, decide: (last) => (last === null ? deployFailedText(e) : null) });
}

/** The deploy look of a round. Its failure (the workflow gone, GitHub's limit) is logged and never stops the red checks. */
async function deployOfRound(repo: string, fetchImpl: typeof fetch): Promise<DeployFailedEvent | null> {
  try {
    return await findFailedDeploy(repo, fetchImpl);
  } catch (e) {
    console.error('[trialog] CI watch: the deploy runs could not be read:', e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** Posts what a round found, red checks first. The new notices. */
async function postRound(store: Store, events: readonly CiFailedEvent[], deploy: DeployFailedEvent | null, room: string): Promise<Message[]> {
  const posted = await postRedChecks(store, events, room);
  const m = deploy ? await postFailedDeploy(store, deploy, room) : null;
  return m ? [...posted, m] : posted;
}

/** One round: the red checks and the deploy, a notice for each one not posted yet. The new notices. */
export async function watchCi(store: Store, settings: CiWatchSettings = ciWatchSettings(), fetchImpl: typeof fetch = fetch): Promise<Message[]> {
  if (!settings.on || !settings.repo) return [];
  const events = await findRedChecks(settings.repo, settings.base, fetchImpl);
  return postRound(store, events, await deployOfRound(settings.repo, fetchImpl), settings.room);
}

const instance = globalThis as unknown as { __trialogCiWatch?: { at: number; job: Promise<unknown> | null } };

/**
 * On a participant's request (lib/http.ts): one round in the background (waitUntil) when the last
 * one is at least five minutes old. GitHub is asked first, and the store is
 * opened only when there is something red to post. A failure (GitHub's limit, the database asleep)
 * is logged and waits for the next five minutes, so a GitHub outage doesn't turn into a request per call.
 */
export function scheduleCiWatch(getStore: () => Promise<Store>, given?: CiWatchSettings, now = Date.now(), fetchImpl: typeof fetch = fetch): void {
  const last = instance.__trialogCiWatch;
  if (last && (last.job || now - last.at < CI_WATCH_EVERY_MS)) return;
  const settings = given ?? ciWatchSettings();
  const repo = settings.repo;
  if (!settings.on || !repo) return;
  const state: { at: number; job: Promise<unknown> | null } = { at: now, job: null };
  instance.__trialogCiWatch = state;
  // GitHub first: a round with nothing red (most of them) never opens the database. GitHub out of
  // reach for the pull requests: the deploy isn't asked either, and the round waits five minutes.
  state.job = findRedChecks(repo, settings.base, fetchImpl)
    .then(async (events) => {
      const deploy = await deployOfRound(repo, fetchImpl);
      return events.length || deploy ? postRound(await getStore(), events, deploy, settings.room) : [];
    })
    .catch((e: unknown) => console.error('[trialog] CI watch failed:', e instanceof Error ? e.message : String(e)))
    .finally(() => { state.job = null; });
  waitUntil(state.job);
}

/** For tests. */
export function resetCiWatchForTests(): void { instance.__trialogCiWatch = undefined; settled.clear(); deployRuns.clear(); }

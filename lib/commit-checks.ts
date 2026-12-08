// A commit's CI checks, for the three places that read them: the CI watch (lib/ci-watch.ts), the
// merge gate (lib/pr-merge.ts) and the pull_request tool (lib/pr-review.ts).
//
// They are read from GitHub's check runs, as before. A fine-grained personal access token can't read
// check runs at all: GitHub offers no «Checks» permission for one, and the check-runs endpoints answer
// 403 (the private repository, hub #3263). With «Actions: read» the same token can read the commit's
// workflow runs and their jobs, and a job's name is the name of its check run («Commit addresses»,
// «Tests, build and type check»). So on a 403 from the check runs, the checks come from there, in the
// same {name, status, conclusion} shape. Two things are lost that way, and the callers say so: checks
// from an app other than GitHub Actions, and the check notes (annotations), which only the check-runs
// API serves.
//
// A repository whose check runs can be read reads them exactly as before: the Actions runs are asked
// only after a 403 that is not GitHub's hourly limit. Nothing here ever turns «could not read» into a
// check: a read that fails says why, and the merge gate refuses on it.

export interface CommitCheck {
  name: string;
  status: string;
  conclusion: string | null;
  /** The check's page on GitHub (a job's page, from the Actions runs), when GitHub gave one. */
  url: string | null;
  /** The check run's id, for its notes; null for a check read from the Actions runs. */
  id: number | null;
  /** How many notes (annotations) the check run has; always 0 for a check read from the Actions runs. */
  notes: number;
}

/**
 * The checks and where they came from, or why they couldn't be read. «actions»: the check runs were
 * refused and the Actions jobs stand in for them (no notes, and only GitHub Actions checks).
 */
export type ChecksRead =
  | { from: 'check-runs' | 'actions'; checks: CommitCheck[] }
  | { from: null; why: string };

/**
 * One GET below https://api.github.com/repos/<repo> (`path` starts with «/»). `limited`: the answer is
 * GitHub's hourly limit (a 403 with no requests left), which is never read as a refusal to fall back on.
 * A caller may also throw on the limit itself, as the CI watch and the pull_request tool do.
 */
export type ChecksGet = (path: string) => Promise<{ status: number; data: unknown; limited?: boolean }>;

/** At most this many pages of 100 check runs (or jobs of one run). */
export const CHECK_PAGES_MAX = 10;
/** At most this many pages of 100 workflow runs on one commit. */
export const ACTIONS_RUN_PAGES_MAX = 3;

/** GitHub's own words for a failed read (its «message», on one line), or its status alone. */
export function githubSaid(res: { status: number; data: unknown }): string {
  const message = (res.data as { message?: unknown } | null)?.message;
  const said = typeof message === 'string' ? message.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  return said ? `GitHub answered ${res.status}: ${said}` : `GitHub answered ${res.status}`;
}

const text = (x: unknown) => (typeof x === 'string' ? x : '');
const orNull = (x: unknown) => (typeof x === 'string' ? x : null);

/** The checks on commit `sha`: its check runs, or its Actions jobs when the check runs are refused. */
export async function commitChecks(get: ChecksGet, sha: string): Promise<ChecksRead> {
  const checks: CommitCheck[] = [];
  for (let page = 1; page <= CHECK_PAGES_MAX; page++) {
    const res = await get(`/commits/${encodeURIComponent(sha)}/check-runs?per_page=100&page=${page}`);
    const list = (res.data as { check_runs?: unknown } | null)?.check_runs;
    if (res.status !== 200 || !Array.isArray(list)) {
      if (page === 1 && res.status === 403 && !res.limited) return actionsChecks(get, sha, githubSaid(res));
      return { from: null, why: `the check runs: ${githubSaid(res)}` };
    }
    for (const r of list as { id?: unknown; name?: unknown; status?: unknown; conclusion?: unknown; html_url?: unknown; output?: { annotations_count?: unknown } | null }[]) {
      checks.push({
        name: text(r.name) || 'a check', status: text(r.status), conclusion: orNull(r.conclusion), url: orNull(r.html_url),
        id: Number.isSafeInteger(r.id) ? (r.id as number) : null, notes: Number(r.output?.annotations_count ?? 0) || 0,
      });
    }
    const total = Number((res.data as { total_count?: unknown }).total_count ?? 0);
    if (list.length < 100 || checks.length >= total) break;
  }
  return { from: 'check-runs', checks };
}

type WorkflowRun = { id: number; name: string; status: string; conclusion: string | null; url: string | null };

/**
 * The commit's checks from its Actions runs: every job of every workflow run on the commit (the latest
 * attempt of each), as check runs list them. A run with no jobs yet (queued) or none at all (a workflow
 * file that failed to start) counts as one check under the workflow's name, so it is never left out.
 */
async function actionsChecks(get: ChecksGet, sha: string, refused: string): Promise<ChecksRead> {
  const why = (what: string, res: { status: number; data: unknown }) => ({ from: null, why: `the check runs: ${refused}; ${what}: ${githubSaid(res)}` }) as const;
  const runs: WorkflowRun[] = [];
  for (let page = 1; page <= ACTIONS_RUN_PAGES_MAX; page++) {
    const res = await get(`/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100&page=${page}`);
    const list = (res.data as { workflow_runs?: unknown } | null)?.workflow_runs;
    if (res.status !== 200 || !Array.isArray(list)) return why('the Actions runs', res);
    for (const r of list as { id?: unknown; name?: unknown; status?: unknown; conclusion?: unknown; html_url?: unknown }[]) {
      // A run without an id can't be asked for its jobs; it still counts, as a check of its own.
      runs.push({ id: Number.isSafeInteger(r.id) ? (r.id as number) : 0, name: text(r.name) || 'a workflow run', status: text(r.status), conclusion: orNull(r.conclusion), url: orNull(r.html_url) });
    }
    const total = Number((res.data as { total_count?: unknown }).total_count ?? 0);
    if (list.length < 100 || runs.length >= total) break;
  }
  const perRun = await Promise.all(runs.map(async (run): Promise<CommitCheck[] | { from: null; why: string }> => {
    const jobs: CommitCheck[] = [];
    for (let page = 1; run.id > 0 && page <= CHECK_PAGES_MAX; page++) {
      const res = await get(`/actions/runs/${run.id}/jobs?per_page=100&page=${page}`);
      const list = (res.data as { jobs?: unknown } | null)?.jobs;
      if (res.status !== 200 || !Array.isArray(list)) return why(`the jobs of Actions run ${run.id}`, res);
      for (const j of list as { name?: unknown; status?: unknown; conclusion?: unknown; html_url?: unknown }[]) {
        jobs.push({ name: text(j.name) || run.name, status: text(j.status), conclusion: orNull(j.conclusion), url: orNull(j.html_url), id: null, notes: 0 });
      }
      const total = Number((res.data as { total_count?: unknown }).total_count ?? 0);
      if (list.length < 100 || jobs.length >= total) break;
    }
    if (jobs.length) return jobs;
    return [{ name: run.name, status: run.status, conclusion: run.status === 'completed' ? run.conclusion : null, url: run.url, id: null, notes: 0 }];
  }));
  const failed = perRun.find((x): x is { from: null; why: string } => !Array.isArray(x));
  if (failed) return failed;
  return { from: 'actions', checks: (perRun as CommitCheck[][]).flat() };
}

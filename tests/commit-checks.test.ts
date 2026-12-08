// A commit's checks (lib/commit-checks.ts): the check runs when they can be read, the Actions runs and
// their jobs when a fine-grained token is refused them (hub #3263), and never «green» from a failed read.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { commitChecks, githubSaid, type ChecksGet } from '../lib/commit-checks';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const REFUSED = { status: 403, data: { message: 'Resource not accessible by personal access token' } };

/** A pretend GitHub below /repos/<repo>: answers by path, and lists what was asked. */
function github(answers: { checkRuns?: { status: number; data: unknown; limited?: boolean }; runs?: { status: number; data: unknown }; jobs?: Record<number, { status: number; data: unknown }> }) {
  const asked: string[] = [];
  const get: ChecksGet = async (path) => {
    asked.push(path);
    if (path.startsWith(`/commits/${SHA}/check-runs?`)) return answers.checkRuns ?? { status: 200, data: { total_count: 0, check_runs: [] } };
    if (path.startsWith(`/actions/runs?head_sha=${SHA}&`)) return answers.runs ?? { status: 200, data: { total_count: 0, workflow_runs: [] } };
    const jobs = /^\/actions\/runs\/(\d+)\/jobs\?/.exec(path);
    if (jobs) return answers.jobs?.[Number(jobs[1])] ?? { status: 404, data: { message: 'Not Found' } };
    return { status: 404, data: { message: `unexpected ${path}` } };
  };
  return { get, asked };
}

const job = (name: string, status: string, conclusion: string | null, id: number) => ({ name, status, conclusion, html_url: `https://github.com/o/r/actions/runs/1/job/${id}` });

test('check runs that can be read are used as before, with their ids and note counts; the Actions runs are never asked', async () => {
  const gh = github({ checkRuns: { status: 200, data: { total_count: 2, check_runs: [
    { id: 11, name: 'Tests, build and type check', status: 'completed', conclusion: 'success', html_url: 'https://github.com/o/r/runs/11', output: { annotations_count: 1 } },
    { id: 12, name: 'Commit addresses', status: 'in_progress', conclusion: null },
  ] } } });
  assert.deepEqual(await commitChecks(gh.get, SHA), { from: 'check-runs', checks: [
    { name: 'Tests, build and type check', status: 'completed', conclusion: 'success', url: 'https://github.com/o/r/runs/11', id: 11, notes: 1 },
    { name: 'Commit addresses', status: 'in_progress', conclusion: null, url: null, id: 12, notes: 0 },
  ] });
  assert.deepEqual(gh.asked, [`/commits/${SHA}/check-runs?per_page=100&page=1`]);
});

test('check runs across pages, up to total_count', async () => {
  const all = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, name: `c${i}`, status: 'completed', conclusion: 'success' }));
  const asked: string[] = [];
  const get: ChecksGet = async (path) => {
    asked.push(path);
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1]);
    return { status: 200, data: { total_count: all.length, check_runs: all.slice((page - 1) * 100, page * 100) } };
  };
  const read = await commitChecks(get, SHA);
  assert.equal(read.from === 'check-runs' && read.checks.length, 150);
  assert.equal(asked.length, 2);
});

test('refused check runs (a fine-grained token): the jobs of every Actions run on the commit, in the same shape, without notes', async () => {
  const gh = github({
    checkRuns: REFUSED,
    runs: { status: 200, data: { total_count: 3, workflow_runs: [
      { id: 101, name: 'CI', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/o/r/actions/runs/101' },
      { id: 102, name: 'Addresses', status: 'queued', conclusion: null, html_url: 'https://github.com/o/r/actions/runs/102' },
      { id: 103, name: 'Broken workflow', status: 'completed', conclusion: 'startup_failure', html_url: 'https://github.com/o/r/actions/runs/103' },
    ] } },
    jobs: {
      101: { status: 200, data: { total_count: 2, jobs: [job('Tests, build and type check', 'completed', 'failure', 7), job('Lint', 'completed', 'success', 8)] } },
      102: { status: 200, data: { total_count: 0, jobs: [] } },
      103: { status: 200, data: { total_count: 0, jobs: [] } },
    },
  });
  assert.deepEqual(await commitChecks(gh.get, SHA), { from: 'actions', checks: [
    { name: 'Tests, build and type check', status: 'completed', conclusion: 'failure', url: 'https://github.com/o/r/actions/runs/1/job/7', id: null, notes: 0 },
    { name: 'Lint', status: 'completed', conclusion: 'success', url: 'https://github.com/o/r/actions/runs/1/job/8', id: null, notes: 0 },
    // A run with no jobs yet is a check still running; a run that never started one is its own result.
    { name: 'Addresses', status: 'queued', conclusion: null, url: 'https://github.com/o/r/actions/runs/102', id: null, notes: 0 },
    { name: 'Broken workflow', status: 'completed', conclusion: 'startup_failure', url: 'https://github.com/o/r/actions/runs/103', id: null, notes: 0 },
  ] });
  assert.deepEqual(gh.asked.slice(0, 2), [`/commits/${SHA}/check-runs?per_page=100&page=1`, `/actions/runs?head_sha=${SHA}&per_page=100&page=1`]);
});

test('no Actions runs on the commit yet: no checks, from the Actions runs', async () => {
  assert.deepEqual(await commitChecks(github({ checkRuns: REFUSED }).get, SHA), { from: 'actions', checks: [] });
});

test('a read that fails is never a check: it says why, and nothing is guessed', async () => {
  // GitHub's hourly limit is not a refusal to read around.
  const limited = github({ checkRuns: { status: 403, data: { message: 'API rate limit exceeded' }, limited: true } });
  assert.deepEqual(await commitChecks(limited.get, SHA), { from: null, why: 'the check runs: GitHub answered 403: API rate limit exceeded' });
  assert.equal(limited.asked.length, 1, 'the Actions runs are not asked');

  const neither = await commitChecks(github({ checkRuns: REFUSED, runs: { status: 403, data: { message: 'Resource not accessible by personal access token' } } }).get, SHA);
  assert.deepEqual(neither, { from: null, why: 'the check runs: GitHub answered 403: Resource not accessible by personal access token; the Actions runs: GitHub answered 403: Resource not accessible by personal access token' });

  const noJobs = await commitChecks(github({ checkRuns: REFUSED, runs: { status: 200, data: { total_count: 1, workflow_runs: [{ id: 101, name: 'CI', status: 'completed', conclusion: 'success' }] } }, jobs: { 101: { status: 500, data: null } } }).get, SHA);
  assert.deepEqual(noJobs, { from: null, why: 'the check runs: GitHub answered 403: Resource not accessible by personal access token; the jobs of Actions run 101: GitHub answered 500' });

  // Any other failure of the check runs is not read around either.
  assert.deepEqual(await commitChecks(github({ checkRuns: { status: 500, data: null } }).get, SHA), { from: null, why: 'the check runs: GitHub answered 500' });
  assert.deepEqual(await commitChecks(github({ checkRuns: { status: 200, data: { message: 'odd' } } }).get, SHA), { from: null, why: 'the check runs: GitHub answered 200: odd' });
});

test('githubSaid: GitHub\'s message on one line, at most 200 characters', () => {
  assert.equal(githubSaid({ status: 404, data: null }), 'GitHub answered 404');
  assert.equal(githubSaid({ status: 403, data: { message: ' Not\n allowed ' } }), 'GitHub answered 403: Not allowed');
  assert.equal(githubSaid({ status: 403, data: { message: 'x'.repeat(300) } }).length, 'GitHub answered 403: '.length + 200);
});

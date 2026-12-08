// Events become cards, step 2: the hub finds red checks on open pull requests itself. A pretend
// GitHub, both stores, the once-per-five-minutes schedule, and the settings.
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { CI_WATCH_EVERY_MS, ciWatchSettings, deployFailedText, findFailedDeploy, findRedChecks, resetCiWatchForTests, scheduleCiWatch, watchCi, type CiWatchSettings } from '../lib/ci-watch';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';
import { WORKSHOP_ROOM } from '../lib/guard';

const REPO = 'zu-dritt/trialog';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const run = (name: string, conclusion: string | null, status = 'completed', id = 1) => ({ name, status, conclusion, html_url: `https://github.com/${REPO}/actions/runs/${id}/job/${id}` });

/** A pretend GitHub: open pull requests and each commit's check runs. Counts what was asked. */
function github(pulls: { number: number; sha: string }[], checks: Record<string, unknown[]>, status = 200) {
  const asked: string[] = [];
  const impl = (async (url: string) => {
    asked.push(url);
    if (status !== 200) return new Response('{}', { status });
    const u = new URL(url);
    if (u.pathname.endsWith('/pulls')) return Response.json(pulls.map((p) => ({ number: p.number, head: { sha: p.sha } })));
    const sha = /\/commits\/([0-9a-f]+)\/check-runs$/.exec(u.pathname)?.[1] ?? '';
    return Response.json({ check_runs: checks[sha] ?? [] });
  }) as unknown as typeof fetch;
  return { impl, asked };
}

const settings = (over: Partial<CiWatchSettings> = {}): CiWatchSettings => ({ on: true, repo: REPO, base: 'playground', room: WORKSHOP_ROOM, ...over });

afterEach(() => { resetCiWatchForTests(); vi.restoreAllMocks(); });

test('settings: on with a repository on Vercel; CI_WATCH=off turns it off, =on turns it on elsewhere', () => {
  assert.equal(ciWatchSettings({ TRIALOG_REPO: REPO, VERCEL: '1' }).on, true);
  assert.equal(ciWatchSettings({ TRIALOG_REPO: REPO }).on, false, 'not on Vercel (tests, a laptop)');
  assert.equal(ciWatchSettings({ TRIALOG_REPO: REPO, CI_WATCH: 'on' }).on, true);
  assert.equal(ciWatchSettings({ TRIALOG_REPO: REPO, VERCEL: '1', CI_WATCH: 'off' }).on, false);
  assert.equal(ciWatchSettings({ VERCEL: '1', CI_WATCH: 'on' }).on, false, 'no repository, nothing to watch');
  assert.deepEqual(ciWatchSettings({ TRIALOG_REPO: REPO, VERCEL: '1' }), { on: true, repo: REPO, base: 'playground', room: 'workshop' });
});

test('only completed red checks count; a commit still running waits; a settled commit is not asked again', async () => {
  const gh = github(
    [{ number: 231, sha: A }, { number: 232, sha: B }, { number: 233, sha: C }],
    {
      [A]: [run('Tests, build and type check', 'failure', 'completed', 7), run('Commit addresses', 'success')],
      [B]: [run('Tests, build and type check', null, 'in_progress'), run('Commit addresses', 'failure')],
      [C]: [run('Tests, build and type check', 'timed_out', 'completed', 9), run('[x](https://evil.example)', 'failure'), run('Lint', 'cancelled')],
    },
  );
  const first = await findRedChecks(REPO, 'playground', gh.impl, {});
  assert.deepEqual(first.map((e) => [e.pr, e.check, e.sha.slice(0, 7)]), [[231, 'Tests, build and type check', 'aaaaaaa'], [233, 'Tests, build and type check', 'ccccccc']]);
  assert.equal(first[0].url, `https://github.com/${REPO}/actions/runs/7/job/7`);
  assert.match(gh.asked[0], /\/repos\/zu-dritt\/trialog\/pulls\?state=open&base=playground&sort=updated&direction=desc&per_page=30$/);
  assert.equal(gh.asked.length, 4);
  await findRedChecks(REPO, 'playground', gh.impl, {});
  assert.equal(gh.asked.length, 4 + 2, 'the second round asks for the pull requests and only the commit still running');
});

test('a fresh push with no check runs yet is not settled: its checks are asked for again, and a red one is found', async () => {
  const checks: Record<string, unknown[]> = { [A]: [] };
  const gh = github([{ number: 231, sha: A }], checks);
  assert.deepEqual(await findRedChecks(REPO, 'playground', gh.impl, {}), []);
  checks[A] = [run('Tests, build and type check', 'failure', 'completed', 5)];
  const later = await findRedChecks(REPO, 'playground', gh.impl, {});
  assert.deepEqual(later.map((e) => [e.pr, e.check]), [[231, 'Tests, build and type check']]);
  assert.equal(gh.asked.filter((u) => u.includes('/check-runs')).length, 2, 'the empty commit was asked again');
});

/** A pretend GitHub whose token may not read check runs (a fine-grained one): the Actions runs and jobs stand in. */
function actionsOnly(pulls: { number: number; sha: string }[], runs: Record<string, { status: number; data: unknown }>, jobs: Record<number, unknown[]>) {
  const asked: string[] = [];
  const impl = (async (url: string) => {
    asked.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith('/pulls')) return Response.json(pulls.map((p) => ({ number: p.number, head: { sha: p.sha } })));
    if (u.pathname.endsWith('/check-runs')) return Response.json({ message: 'Resource not accessible by personal access token' }, { status: 403 });
    if (u.pathname.endsWith('/actions/runs')) { const r = runs[u.searchParams.get('head_sha') ?? '']; return Response.json(r.data, { status: r.status }); }
    const id = /\/actions\/runs\/(\d+)\/jobs$/.exec(u.pathname)?.[1];
    if (id) return Response.json({ total_count: (jobs[Number(id)] ?? []).length, jobs: jobs[Number(id)] ?? [] });
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  return { impl, asked };
}

test('check runs refused (a fine-grained token): the red jobs of the commit\'s Actions runs become the same notices', async () => {
  const gh = actionsOnly(
    [{ number: 231, sha: A }, { number: 232, sha: B }],
    {
      [A]: { status: 200, data: { total_count: 1, workflow_runs: [{ id: 7, name: 'CI', status: 'completed', conclusion: 'failure' }] } },
      [B]: { status: 200, data: { total_count: 1, workflow_runs: [{ id: 8, name: 'CI', status: 'in_progress', conclusion: null }] } },
    },
    { 7: [run('Tests, build and type check', 'failure', 'completed', 7), run('Commit addresses', 'success')], 8: [run('Tests, build and type check', null, 'in_progress', 8)] },
  );
  const found = await findRedChecks(REPO, 'playground', gh.impl, {});
  assert.deepEqual(found.map((e) => [e.pr, e.check, e.url]), [[231, 'Tests, build and type check', `https://github.com/${REPO}/actions/runs/7/job/7`]]);
  assert.ok(gh.asked.some((u) => u.endsWith(`/actions/runs?head_sha=${A}&per_page=100&page=1`)));
});

test('neither the check runs nor the Actions runs can be read: the round fails and says why, nothing is posted as red or green', async () => {
  const gh = actionsOnly([{ number: 231, sha: A }], { [A]: { status: 403, data: { message: 'Resource not accessible by personal access token' } } }, {});
  await assert.rejects(findRedChecks(REPO, 'playground', gh.impl, {}), /the checks of aaaaaaa could not be read: the check runs: GitHub answered 403: .*; the Actions runs: GitHub answered 403/);
});

test('a check that failed to start counts as red; cancelled, skipped and neutral do not', async () => {
  const gh = github([{ number: 240, sha: B }], { [B]: [run('Tests, build and type check', 'startup_failure', 'completed', 3), run('Lint', 'cancelled'), run('Docs', 'skipped'), run('Notes', 'neutral')] });
  assert.deepEqual((await findRedChecks(REPO, 'playground', gh.impl, {})).map((e) => e.check), ['Tests, build and type check']);
});

test('GitHub out of reach or at its limit is an error, said plainly', async () => {
  await assert.rejects(findRedChecks(REPO, 'playground', github([], {}, 403).impl, {}), /hourly limit/);
  await assert.rejects(findRedChecks(REPO, 'playground', github([], {}, 502).impl, {}), /GitHub answered 502/);
});

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

async function withWorkshop(store: Store): Promise<Store> {
  await store.createRoom({ id: WORKSHOP_ROOM, name: 'Workshop', created_by: 'david' });
  return store;
}

test('both stores: each red check is posted once, the same notice POST /api/events makes; off posts nothing', async () => {
  const sql = createSqlStore(pgliteDb(new PGlite()));
  await sql.ensure();
  for (const store of [await withWorkshop(createMemoryStore()), await withWorkshop(sql)]) {
    resetCiWatchForTests();
    const gh = github([{ number: 231, sha: A }], { [A]: [run('Tests, build and type check', 'failure', 'completed', 7)] });
    assert.deepEqual(await watchCi(store, settings({ on: false }), gh.impl), []);
    assert.equal(gh.asked.length, 0, 'off: GitHub is not asked');
    const posted = await watchCi(store, settings(), gh.impl);
    assert.deepEqual(posted.map((m) => [m.sender, m.room, m.text]), [['hub', WORKSHOP_ROOM, `❌ CI red on PR 231 · Tests, build and type check · aaaaaaa: https://github.com/${REPO}/actions/runs/7/job/7`]]);
    resetCiWatchForTests();
    assert.deepEqual(await watchCi(store, settings(), gh.impl), [], 'a later round (or another instance) posts it no second time');
  }
});

test('scheduleCiWatch: at most once every five minutes, in the background; a failure waits for the next turn', async () => {
  const store = await withWorkshop(createMemoryStore());
  const gh = github([{ number: 231, sha: A }], { [A]: [run('Tests, build and type check', 'failure')] });
  let opened = 0;
  const getStore = async () => { opened++; return store; };
  const t0 = Date.UTC(2026, 10, 30, 12);
  scheduleCiWatch(getStore, settings({ on: false }), t0, gh.impl);
  assert.equal(opened, 0, 'off: the store is not even opened');
  scheduleCiWatch(getStore, settings(), t0, gh.impl);
  scheduleCiWatch(getStore, settings(), t0 + 1000, gh.impl);
  await vi.waitFor(() => assert.equal(opened, 1));
  scheduleCiWatch(getStore, settings(), t0 + CI_WATCH_EVERY_MS - 1, gh.impl);
  assert.equal(opened, 1, 'not again within five minutes');
  await vi.waitFor(() => assert.equal(gh.asked.length, 3), { timeout: 3000 });
  assert.match(gh.asked[2], /\/actions\/workflows\/playground-deploy\.yml\/runs\?per_page=1$/, 'and the deploy, in the same round');

  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const down = github([], {}, 503);
  scheduleCiWatch(getStore, settings(), t0 + CI_WATCH_EVERY_MS, down.impl);
  await vi.waitFor(() => assert.equal(error.mock.calls.length, 1));
  assert.match(String(error.mock.calls[0][1]), /GitHub answered 503/);
  scheduleCiWatch(getStore, settings(), t0 + CI_WATCH_EVERY_MS + 1000, down.impl);
  assert.equal(down.asked.length, 1, 'an outage is not asked again before the next five minutes');
  assert.equal(opened, 1, 'GitHub down: the store was not opened');
});

test('scheduleCiWatch asks GitHub first: a round with nothing red never opens the store', async () => {
  const store = await withWorkshop(createMemoryStore());
  let opened = 0;
  const getStore = async () => { opened++; return store; };
  const green = github([{ number: 231, sha: A }], { [A]: [run('Tests, build and type check', 'success')] });
  scheduleCiWatch(getStore, settings(), Date.UTC(2026, 10, 30, 12), green.impl);
  await vi.waitFor(() => assert.equal(green.asked.length, 3));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(opened, 0);
});

// Step 5, «deploy_failed»: the newest run of the Playground deploy workflow.
const D = 'd'.repeat(40);
const deployRun = (id: number, conclusion: string | null, status = 'completed', over: Record<string, unknown> = {}) =>
  ({ id, status, conclusion, head_sha: D, html_url: `https://github.com/${REPO}/actions/runs/${id}`, ...over });
const steps = (...list: [string, string | null][]) => ({ jobs: [{ name: 'Deploy Playground', steps: list.map(([name, conclusion]) => ({ name, conclusion })) }] });

/** A pretend GitHub with no open pull requests, the deploy workflow's newest run, and that run's jobs. */
function deploys(runs: unknown[], jobs: Record<number, unknown> = {}, status = 200) {
  const asked: string[] = [];
  const impl = (async (url: string) => {
    asked.push(url);
    if (status !== 200 && url.includes('/actions/')) return new Response('{}', { status });
    const u = new URL(url);
    if (u.pathname.endsWith('/pulls')) return Response.json([]);
    if (u.pathname.endsWith('/actions/workflows/playground-deploy.yml/runs')) return Response.json({ workflow_runs: runs });
    const id = Number(/\/actions\/runs\/(\d+)\/jobs$/.exec(u.pathname)?.[1]);
    return Response.json(jobs[id] ?? { jobs: [] });
  }) as unknown as typeof fetch;
  return { impl, asked };
}

test('deploy: a failed newest run is found with its failing step; running, green and cancelled are not', async () => {
  const red = deploys([deployRun(501, 'failure')], { 501: steps(['Check out the repository', 'success'], ['Decide whether to deploy', 'success'], ['Deploy to the playground alias', 'failure'], ['Say what was deployed', 'skipped']) });
  const e = await findFailedDeploy(REPO, red.impl, {});
  assert.deepEqual(e, { kind: 'deploy_failed', run: 501, sha: D, step: 'Deploy to the playground alias', url: `https://github.com/${REPO}/actions/runs/501` });
  assert.equal(deployFailedText(e!), `🚨 Playground deploy failed · run 501 · ddddddd · step «Deploy to the playground alias»: https://github.com/${REPO}/actions/runs/501`);
  assert.deepEqual(red.asked.map((u) => new URL(u).pathname + new URL(u).search), [
    '/repos/zu-dritt/trialog/actions/workflows/playground-deploy.yml/runs?per_page=1',
    '/repos/zu-dritt/trialog/actions/runs/501/jobs?per_page=30',
  ]);
  await findFailedDeploy(REPO, red.impl, {});
  assert.equal(red.asked.length, 3, 'a run already looked at: only the runs are asked again, not its jobs');

  resetCiWatchForTests();
  for (const [run, why] of [[deployRun(502, null, 'in_progress'), 'running'], [deployRun(503, 'success'), 'green'], [deployRun(504, 'cancelled'), 'cancelled'], [deployRun(505, 'skipped'), 'skipped']] as const) {
    const gh = deploys([run]);
    assert.equal(await findFailedDeploy(REPO, gh.impl, {}), null, why);
    assert.ok(!gh.asked.some((u) => u.includes('/jobs')), `${why}: no jobs asked`);
  }
  assert.equal(await findFailedDeploy(REPO, deploys([]).impl, {}), null, 'no run yet');
  assert.equal((await findFailedDeploy(REPO, deploys([deployRun(506, 'timed_out')], { 506: steps(['Deploy', 'timed_out']) }).impl, {}))?.step, 'Deploy', 'a timeout counts');
});

test('deploy: fields that don\'t pass the guards: no step named, or no notice at all', async () => {
  const odd = await findFailedDeploy(REPO, deploys([deployRun(601, 'failure')], { 601: steps(['[x](https://evil.example)', 'failure']) }).impl, {});
  assert.equal(odd?.step, null, 'a step name that could be Markdown is left out');
  assert.equal(deployFailedText(odd!), `🚨 Playground deploy failed · run 601 · ddddddd: https://github.com/${REPO}/actions/runs/601`);
  assert.equal((await findFailedDeploy(REPO, deploys([deployRun(602, 'failure')], { 602: { jobs: [] } }).impl, {}))?.step, null, 'no failed step found');
  assert.equal(await findFailedDeploy(REPO, deploys([deployRun(603, 'failure', 'completed', { html_url: 'https://evil.example/x' })]).impl, {}), null, 'a link out of the repository');
  assert.equal(await findFailedDeploy(REPO, deploys([deployRun(604, 'failure', 'completed', { head_sha: 'not-a-sha' })]).impl, {}), null);
  assert.equal(await findFailedDeploy(REPO, deploys([{ ...deployRun(605, 'failure'), id: 'x' }]).impl, {}), null);
});

test('deploy, both stores: one notice per failed run in the Workshop, never twice; a deploy look that fails doesn\'t stop the red checks', async () => {
  const sql = createSqlStore(pgliteDb(new PGlite()));
  await sql.ensure();
  for (const store of [await withWorkshop(createMemoryStore()), await withWorkshop(sql)]) {
    resetCiWatchForTests();
    const gh = deploys([deployRun(12, 'failure')], { 12: steps(['Deploy', 'failure']) });
    const posted = await watchCi(store, settings(), gh.impl);
    assert.deepEqual(posted.map((m) => [m.sender, m.room, m.text]), [['hub', WORKSHOP_ROOM, `🚨 Playground deploy failed · run 12 · ddddddd · step «Deploy»: https://github.com/${REPO}/actions/runs/12`]]);
    resetCiWatchForTests();
    assert.deepEqual(await watchCi(store, settings(), gh.impl), [], 'a later round (or another instance) posts it no second time');
    resetCiWatchForTests();
    const next = await watchCi(store, settings(), deploys([deployRun(123, 'failure')], { 123: steps(['Deploy', 'failure']) }).impl);
    assert.equal(next.length, 1, 'run 123 is another run than run 12');

    resetCiWatchForTests();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mixed = github([{ number: 231, sha: A }], { [A]: [run('Tests, build and type check', 'failure', 'completed', 7)] });
    const both = await watchCi(store, settings(), mixed.impl);
    assert.deepEqual(both.map((m) => m.text.slice(0, 14)), ['❌ CI red on PR'], 'the pretend GitHub answers no list for the deploy runs: no deploy notice, and the red check is still posted');
    const gone = await watchCi(store, settings(), deploys([], {}, 404).impl);
    assert.deepEqual(gone, []);
    assert.match(String(error.mock.calls.at(-1)?.[1]), /GitHub answered 404/, 'the workflow missing is logged, not thrown');
    error.mockRestore();
  }
});

test('scheduleCiWatch: a failed deploy alone opens the store and posts its notice', async () => {
  const store = await withWorkshop(createMemoryStore());
  let opened = 0;
  const getStore = async () => { opened++; return store; };
  const gh = deploys([deployRun(77, 'failure')], { 77: steps(['Deploy', 'failure']) });
  scheduleCiWatch(getStore, settings(), Date.UTC(2026, 10, 30, 13), gh.impl);
  await vi.waitFor(async () => assert.ok((await store.list({ room: WORKSHOP_ROOM, limit: 10 })).some((m) => m.text.startsWith('🚨 Playground deploy failed · run 77 · '))));
  assert.equal(opened, 1);
});

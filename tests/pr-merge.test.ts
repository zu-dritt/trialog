// Merging through the hub (lib/pr-merge.ts, POST /api/pr/<n>/merge, the MCP tool merge_pr;
// playground #2243): every refusal, the squash at the approved commit, the hourly limit, a hub
// without the token, and the one Workshop line. GitHub is mocked; the store is PGlite and memory.
import { afterEach, beforeAll, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { currentGuard } from '../lib/guard-hub';
import { parseParticipants } from '../lib/participants';
import {
  MERGES_PER_HOUR, MERGE_LINE_PREFIX, approvedInHub, authorAgent, mergeCommit, mergeLine, mergePullRequest, mergeSettings, protectedBy, signedBy, type MergeSettings, asksSecondRead } from '../lib/pr-merge';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OTHER = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890';
const MERGED = 'c3d4e5f60718293a4b5c6d7e8f9012345678901a';
const TOKEN = 'github_pat_test_merge_token_0123456789';
const BODY = '## What\n\nA close button.\n\nAuthor agent: claude\n\n🤖 Generated with Claude Code';
const open = (over: Record<string, unknown>) => ({ state: 'open', draft: false, body: BODY, base: { ref: 'playground' }, head: HEAD, mergeable: true, ...over });
const settings = (over: Partial<MergeSettings> = {}): MergeSettings => ({ agents: ['google'], token: TOKEN, repo: 'zu-dritt/trialog', authors: ['grok', 'claude', 'google'], room: 'workshop', ...over });
const HEAD = { sha: SHA, repo: { full_name: 'zu-dritt/trialog' } };
const commit = (author: string, message: string, committer = author) => ({ commit: { author: { name: author }, committer: { name: committer }, message } });
const CLAUDE_COMMIT = commit('Claude', 'Close for decision cards\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>');

interface FakeGitHub {
  pr: Record<string, unknown> | null;
  files: { filename: string; previous_filename?: string }[];
  checks: { name: string; status: string; conclusion: string | null }[];
  commits: { commit: { author: { name: string }; committer: { name: string }; message: string } }[];
  merge: { status: number; body: unknown };
  /** When set, the check runs answer this (a fine-grained token: 403); «limited» marks GitHub's hourly limit. */
  checkRuns?: { status: number; limited?: boolean };
  /** The commit's Actions runs and each one's jobs; `status` other than 200 refuses them. */
  actions?: { status?: number; runs: { id: number; name: string; status: string; conclusion: string | null }[]; jobs: Record<number, { name: string; status: string; conclusion: string | null }[]> };
  calls: { method: string; url: string; body: unknown; auth: string | null }[];
}

function fakeGitHub(over: Partial<FakeGitHub> = {}): FakeGitHub & { fetch: typeof fetch } {
  const gh: FakeGitHub = {
    pr: { number: 215, state: 'open', merged: false, title: 'Close for decision cards', body: BODY, mergeable: true, changed_files: 2, base: { ref: 'playground' }, head: HEAD },
    files: [{ filename: 'lib/decision.ts' }, { filename: 'tests/decision-close.test.ts' }],
    checks: [{ name: 'test', status: 'completed', conclusion: 'success' }, { name: 'build', status: 'completed', conclusion: 'success' }],
    merge: { status: 200, body: { merged: true, sha: MERGED, message: 'Pull Request successfully merged' } },
    commits: [CLAUDE_COMMIT],
    calls: [],
    ...over,
  };
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    gh.calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: headers.get('authorization') });
    const path = url.replace('https://api.github.com/repos/zu-dritt/trialog', '');
    const page = Number(new URL(url).searchParams.get('page') ?? 1);
    if (method === 'GET' && /^\/pulls\/\d+$/.test(path)) return gh.pr ? answer(200, gh.pr) : answer(404, { message: 'Not Found' });
    if (method === 'GET' && /^\/pulls\/\d+\/commits\?/.test(path)) return answer(200, gh.commits.slice((page - 1) * 100, page * 100));
    if (method === 'GET' && /^\/pulls\/\d+\/files\?/.test(path)) return answer(200, gh.files.slice((page - 1) * 100, page * 100));
    if (method === 'GET' && /^\/commits\/[0-9a-f]{40}\/check-runs\?/.test(path) && gh.checkRuns) {
      const res = answer(gh.checkRuns.status, { message: gh.checkRuns.limited ? 'API rate limit exceeded' : 'Resource not accessible by personal access token' });
      if (gh.checkRuns.limited) res.headers.set('x-ratelimit-remaining', '0');
      return res;
    }
    if (method === 'GET' && /^\/actions\/runs\?head_sha=[0-9a-f]{40}&/.test(path) && gh.actions) {
      return (gh.actions.status ?? 200) === 200 ? answer(200, { total_count: gh.actions.runs.length, workflow_runs: gh.actions.runs }) : answer(gh.actions.status!, { message: 'Resource not accessible by personal access token' });
    }
    const jobsOf = /^\/actions\/runs\/(\d+)\/jobs\?/.exec(path);
    if (method === 'GET' && jobsOf && gh.actions) {
      const jobs = gh.actions.jobs[Number(jobsOf[1])] ?? [];
      return answer(200, { total_count: jobs.length, jobs });
    }
    if (method === 'GET' && /^\/commits\/[0-9a-f]{40}\/check-runs\?/.test(path)) return answer(200, { total_count: gh.checks.length, check_runs: gh.checks.slice((page - 1) * 100, page * 100) });
    if (method === 'PUT' && /^\/pulls\/\d+\/merge$/.test(path)) return answer(gh.merge.status, gh.merge.body);
    return answer(404, { message: `unexpected ${method} ${path}` });
  }) as typeof fetch;
  return Object.assign(gh, { fetch: fetchImpl });
}

const merges = (gh: FakeGitHub) => gh.calls.filter((c) => c.method === 'PUT');
const lines = async (store: Store, room = 'workshop') => (await store.list({ limit: 200, room })).filter((m) => m.sender === 'hub' && m.text.startsWith(MERGE_LINE_PREFIX));

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

/** A hub with the Workshop room, where Google and Grok have each approved PR 215 at SHA. */
const withWorkshop = async (store: Store) => {
  await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'david' });
  for (const sender of ['google', 'grok']) await store.add({ sender, recipient: null, text: `Review of PR 215: looks right.\n\nApproved PR 215 @ ${SHA}` });
  return store;
};
const bare = async () => { const store = createMemoryStore(); await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'david' }); return store; };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test('the settings: google by default, the merge token alone, the repository and the Workshop room', () => {
  assert.deepEqual(mergeSettings({}), { agents: ['google'], token: null, repo: null, authors: ['grok', 'claude'], room: 'workshop' });
  assert.deepEqual(mergeSettings({ MERGE_PR_AGENTS: '  ' }).agents, [], 'set but blank: nobody, not google');
  assert.deepEqual(mergeSettings({ MERGE_PR_AGENTS: '' }).agents, [], 'empty: nobody');
  assert.deepEqual(mergeSettings({ TRIALOG_GITHUB_MERGE_TOKEN: ` ${TOKEN} `, TRIALOG_REPO: 'zu-dritt/trialog', GUARD_WORKSHOP_ROOM: 'shop' }),
    { agents: ['google'], token: TOKEN, repo: 'zu-dritt/trialog', authors: ['grok', 'claude'], room: 'shop' });
  const roster = { PARTICIPANTS: 'david:human,grok:agent,google:agent', DAVID_TOKEN: 'd'.repeat(20), GROK_TOKEN: 'g'.repeat(20), GOOGLE_TOKEN: 'o'.repeat(20) };
  assert.deepEqual(mergeSettings(roster).authors, ['grok', 'google'], 'the agents of PARTICIPANTS, never a human');
  assert.deepEqual(mergeSettings({ MERGE_PR_AGENTS: 'Google, gemini ,not a name!,google' }).agents, ['google', 'gemini']);
  assert.equal(mergeSettings({ TRIALOG_GITHUB_TOKEN: TOKEN }).token, null, 'never the read token');
});

test('protected paths: the database, CI, deploy scripts, the bridge, the permit, and the merge route and tool', () => {
  for (const path of ['lib/http.ts', 'lib/participants.ts', 'app/links.ts', 'lib/store.ts', 'lib/shared.ts', 'Lib/Store.ts', 'bridge/core.ts', 'lib/extra.sql', 'docs/seed.sql', 'drizzle.config.ts', 'drizzle/0001.sql', 'lib/schema.ts', 'migrations/024_x.sql', 'Migrations/024.sql', 'schema.sql', '.github/workflows/ci.yml', 'scripts/playground-deploy.sh', 'scripts/sub/deploy.ts',
    'lib/hub-permit.ts', 'lib/pr-merge.ts', 'lib/commit-checks.ts', 'app/api/pr/[n]/merge/route.ts', 'lib/mcp.ts', 'app/api/mcp/route.ts', './schema.sql',
    'lib/run-check.ts', 'Lib/Run-Check-Vercel.ts', 'app/api/pr/[n]/check/route.ts']) {
    assert.notEqual(protectedBy(path), null, path);
  }
  // Since playground decision #2952 the connectors are merged by the reviewer, like any other file.
  for (const path of ['connectors/grok/decide.ts', 'connectors/supervisor/page.ts', 'Connectors/supervisor/update.ts']) assert.equal(protectedBy(path), null, path);
  for (const path of ['lib/decision.ts', 'tests/schema-before-any-participants.sql', 'tests/fixtures/x.sql', 'docs/connectors.md', 'lib/store-extra.ts', 'lib/shared-ui.ts', 'tests/store.test.ts', 'docs/api.md', 'scripts/check-addresses.mjs', 'app/api/pr/[n]/route.ts', 'lib/mcp-extra.ts', 'docs/migrations.md']) {
    assert.equal(protectedBy(path), null, path);
  }
});

test('the author line: one name, in any case, with a little Markdown around it; none, or two names, is no author', () => {
  assert.equal(authorAgent('Text\n\nAuthor agent: claude\n'), 'claude');
  assert.equal(authorAgent('**Author agent:** Grok'), 'grok');
  assert.equal(authorAgent('- author agent: claude.'), 'claude');
  assert.equal(authorAgent('Author agent: claude\nAuthor agent: Claude'), 'claude', 'the same name twice');
  assert.equal(authorAgent('Author agent: claude\nAuthor agent: grok'), null);
  assert.equal(authorAgent('The author agent: claude wrote this'), null, 'only a line of its own');
  assert.equal(authorAgent('Author agent: claude and grok'), null);
  assert.equal(authorAgent(''), null);
  assert.equal(authorAgent(null), null);
});

test('another listed reviewer merges what Claude wrote: Grok, once the orchestrator adds it', async () => {
  const store = await withWorkshop(createMemoryStore());
  const gh = fakeGitHub();
  const res = await mergePullRequest(store, { caller: 'grok', number: 215, sha: SHA }, settings({ agents: ['google', 'grok'] }), gh.fetch);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal((merges(gh)[0].body as { commit_message: string }).commit_message, 'Reviewed and merged by grok via the hub.');
  assert.deepEqual((await lines(store)).map((m) => m.text), ['Merged PR 215 «Close for decision cards» (reviewed by grok)']);
  assert.equal((await mergePullRequest(store, { caller: 'grok', number: 215, sha: SHA }, settings(), fakeGitHub().fetch)).status, 403, 'not listed by default');
});

test('the commit and the Workshop line', () => {
  assert.deepEqual(mergeCommit(215, 'Close for decision cards', 'google', 'Checked on PGlite.'), {
    commit_title: 'Close for decision cards (#215)',
    commit_message: 'Reviewed and merged by google via the hub. Checked on PGlite.',
  });
  assert.equal(mergeCommit(215, 'T', 'google', '').commit_message, 'Reviewed and merged by google via the hub.');
  assert.equal(mergeCommit(215, 'Close for decision cards (#215)', 'google', '').commit_title, 'Close for decision cards (#215)', 'not «(#215) (#215)»');
  assert.equal(mergeCommit(215, 'Follow-up to (#200) ', 'google', '').commit_title, 'Follow-up to (#215)', 'a trailing «(#n)» is replaced by this one');
  assert.equal(mergeLine(215, 'Close for\ndecision cards', 'google'), 'Merged PR 215 «Close for decision cards» (reviewed by google)');
});

const stores: [string, () => Promise<{ store: Store; age?: (id: number) => Promise<void> }>][] = [
  ['sql (PGlite)', async () => {
    const pg = new PGlite();
    const store = createSqlStore(pgliteDb(pg));
    return { store, age: async (id) => { await pg.query(`UPDATE messages SET created_at = now() - interval '61 minutes' WHERE id = $1`, [id]); } };
  }],
  ['memory', async () => ({ store: createMemoryStore() })],
];

for (const [name, make] of stores) {
  test(`${name}: hubNoticesInLastHour counts the hub's lines with that prefix in that room, of the last hour`, async () => {
    const { store, age } = await make();
    await withWorkshop(store);
    await store.createRoom({ id: 'other', name: 'Other', created_by: 'david' });
    const one = await store.addHubNoticeOnce({ room: 'workshop', prefix: MERGE_LINE_PREFIX, decide: () => mergeLine(1, 'one', 'google') });
    await store.addHubNoticeOnce({ room: 'workshop', prefix: MERGE_LINE_PREFIX, decide: () => mergeLine(2, 'two', 'google') });
    await store.addHubNoticeOnce({ room: 'other', prefix: MERGE_LINE_PREFIX, decide: () => mergeLine(3, 'three', 'google') });
    await store.addHubNoticeOnce({ room: 'workshop', prefix: 'Playground now on ', decide: () => 'Playground now on a1b2c3d' });
    await store.add({ sender: 'grok', recipient: null, text: 'Merged PR 9 «by hand»', room: 'workshop' });
    assert.equal(await store.hubNoticesInLastHour('workshop', MERGE_LINE_PREFIX), 2, 'not another room, prefix or sender');
    if (age) {
      await age(one!.id);
      assert.equal(await store.hubNoticesInLastHour('workshop', MERGE_LINE_PREFIX), 1, 'a line older than an hour no longer counts');
    }
  });

  test(`${name}: a connectors/ pull request merges like any other (decision #2952), unless it asks for a second read`, async () => {
    const { store } = await make();
    await withWorkshop(store);
    const gh = fakeGitHub({ files: [{ filename: 'connectors/supervisor/page.ts' }, { filename: 'tests/supervisor-update.test.ts' }] });
    const res = await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), gh.fetch);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(merges(gh).length, 1);
    assert.equal(asksSecondRead('Author agent: claude\n\nSecond read: runs git on the Mac'), true);
    assert.equal(asksSecondRead('> **Second read:** yes'), true);
    assert.equal(asksSecondRead('No second read is needed here.'), false);
    assert.equal(asksSecondRead(null), false);
  });

  test(`${name}: the happy path squashes at the approved commit and posts one Workshop line that counts for no guard`, async () => {
    const { store } = await make();
    await withWorkshop(store);
    const gh = fakeGitHub();
    const res = await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA.toUpperCase(), note: 'Checked the close button.' }, settings(), gh.fetch);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.merged, true);
    assert.equal(res.data.sha, MERGED);
    assert.equal(merges(gh).length, 1);
    assert.match(merges(gh)[0].url, /\/pulls\/215\/merge$/);
    assert.deepEqual(merges(gh)[0].body, {
      merge_method: 'squash', sha: SHA,
      commit_title: 'Close for decision cards (#215)',
      commit_message: 'Reviewed and merged by google via the hub. Checked the close button.',
    });
    assert.ok(gh.calls.every((c) => c.auth === `Bearer ${TOKEN}`), 'every call with the merge token');
    const posted = await lines(store);
    assert.deepEqual(posted.map((m) => [m.text, m.recipient]), [['Merged PR 215 «Close for decision cards» (reviewed by google)', null]]);
    assert.equal(res.data.message_id, posted[0].id);
    assert.deepEqual(await lines(store, 'main'), [], 'nothing in Main');
    const roster = parseParticipants('david:human,grok:agent,claude:agent,google:agent');
    const guard = await currentGuard(store, { roster, limits: { perHour: 1, inARow: 1, perDay: 1 }, workshop: { room: 'workshop', limits: { perHour: 1, inARow: 1, perDay: 1 } } }, 'workshop');
    assert.deepEqual(guard, { hour: 0, inARow: 0, day: 0, tripped: null }, 'the hub\'s line is no agent message');
    assert.deepEqual(await store.listPendingWakes(), [], 'and it wakes no one');
  });

  test(`${name}: at most ${MERGES_PER_HOUR} merges an hour through the hub`, async () => {
    const { store } = await make();
    await withWorkshop(store);
    for (let i = 1; i < MERGES_PER_HOUR; i++) await store.addHubNoticeOnce({ room: 'workshop', prefix: MERGE_LINE_PREFIX, decide: () => mergeLine(i, `pr ${i}`, 'google') });
    const gh = fakeGitHub();
    assert.equal((await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), gh.fetch)).status, 200, 'the 30th still goes');
    const again = fakeGitHub();
    const res = await mergePullRequest(store, { caller: 'google', number: 216, sha: SHA }, settings(), again.fetch);
    assert.equal(res.status, 429);
    assert.match(String(res.data.error), /At most 30 merges an hour/);
    assert.equal(again.calls.length, 0, 'GitHub is not even asked');
  });
}

test('the hourly limit opens again after an hour (memory clock)', async () => {
  let clock = Date.parse('2026-11-30T09:00:00Z');
  const store = await withWorkshop(createMemoryStore({ now: () => clock }));
  for (let i = 0; i < MERGES_PER_HOUR; i++) await store.addHubNoticeOnce({ room: 'workshop', prefix: MERGE_LINE_PREFIX, decide: () => mergeLine(i + 1, 't', 'google') });
  assert.equal((await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), fakeGitHub().fetch)).status, 429);
  clock += 61 * 60_000;
  assert.equal((await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), fakeGitHub().fetch)).status, 200);
});

test('refusals: each rule, with a clear text, and no merge', async () => {
  const cases: [string, Partial<FakeGitHub> | null, Partial<{ caller: string; number: number; sha: unknown; note: unknown }>, Partial<MergeSettings>, number, RegExp][] = [
    ['not in MERGE_PR_AGENTS', null, { caller: 'claude' }, {}, 403, /Only google may merge through the hub/],
    ['nobody listed', null, { caller: 'google' }, { agents: [] }, 403, /Only nobody may merge/],
    ['no token', null, {}, { token: null }, 503, /Merging is not set up on this hub/],
    ['no repository', null, {}, { repo: null }, 503, /Merging is not set up on this hub/],
    ['a short sha', null, { sha: 'a1b2c3d' }, {}, 400, /full 40-character head commit/],
    ['no sha', null, { sha: undefined }, {}, 400, /full 40-character/],
    ['a note that is not text', null, { note: 7 }, {}, 400, /«note» must be text/],
    ['a long note', null, { note: 'x'.repeat(501) }, {}, 400, /at most 500 characters/],
    ['no Workshop room', null, {}, { room: 'nowhere' }, 503, /needs the nowhere room/],
    ['no such PR', { pr: null }, {}, {}, 404, /There is no PR 215/],
    ['closed', { pr: { state: 'closed', merged: false, base: { ref: 'playground' }, head: { sha: SHA } } }, {}, {}, 409, /not open \(closed\)/],
    ['already merged', { pr: { state: 'closed', merged: true, base: { ref: 'playground' }, head: { sha: SHA } } }, {}, {}, 409, /already merged/],
    ['into main', { pr: open({ base: { ref: 'main' } }) }, {}, {}, 409, /goes into main\. The hub merges into playground only/],
    ['new commits since the approval', { pr: open({ head: { ...HEAD, sha: OTHER } }) }, {}, {}, 409, /now at b2c3d4e, not at a1b2c3d, which you approved/],
    ['no author line', { pr: open({ body: '## What\n\nA close button.' }) }, {}, {}, 403, /doesn't say who wrote it: its description needs one line «Author agent: <name>»/],
    ['an empty description', { pr: open({ body: null }) }, {}, {}, 403, /doesn't say who wrote it/],
    ['two different authors', { pr: open({ body: 'Author agent: claude\nAuthor agent: grok' }) }, {}, {}, 403, /doesn't say who wrote it/],
    ['the caller wrote it', { pr: open({ body: 'Author agent: Google' }) }, {}, {}, 403, /names you as its author \(Author agent: google\)\. A reviewer never merges its own work/],
    ['Grok, now listed, wrote it', { pr: open({ body: BODY.replace('claude', 'grok') }) }, { caller: 'grok' }, { agents: ['google', 'grok'] }, 403, /names you as its author/],
    ['a fork', { pr: open({ head: { sha: SHA, repo: { full_name: 'someone/trialog' } } }) }, {}, {}, 403, /comes from someone\/trialog, not a branch of zu-dritt\/trialog/],
    ['a deleted fork', { pr: open({ head: { sha: SHA, repo: null } }) }, {}, {}, 403, /comes from a deleted repository/],
    ['an unknown author', { pr: open({ body: 'Author agent: mallory' }) }, {}, {}, 403, /names mallory as its author, who is no agent of this hub \(grok, claude, google\)/],
    ['a human named as author', { pr: open({ body: 'Author agent: david' }) }, {}, {}, 403, /names david as its author, who is no agent/],
    ['a draft', { pr: open({ draft: true }) }, {}, {}, 409, /PR 215 is a draft/],
    ['the author asks for a second read', { pr: open({ body: `${BODY}\nSecond read: runs git on the Mac` }), files: [{ filename: 'connectors/supervisor/update.ts' }] }, {}, {}, 403, /PR 215 asks for a second read \(a «Second read:» line in its description\)\. Grok or the human orchestrator merges it/],
    ['a second read asked in a list item', { pr: open({ body: `${BODY}\n- **Second read:** please` }) }, {}, {}, 403, /asks for a second read/],
    ['bridge/', { files: [{ filename: 'bridge/core.ts' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /bridge\/core\.ts/],
    ['lib/http.ts', { files: [{ filename: 'lib/http.ts' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /\(lib\/http\.ts\)/],
    ['lib/participants.ts', { files: [{ filename: 'lib/participants.ts' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /\(lib\/participants\.ts\)/],
    ['app/links.ts', { files: [{ filename: 'app/links.ts' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /\(app\/links\.ts\)/],
    ['a commit by Google', { commits: [CLAUDE_COMMIT, commit('Google', 'Fix a typo')] }, {}, {}, 403, /looks like your own work: a commit's author is Google\. The «Author agent:» line is declared, not proven/],
    ['committed by Gemini', { commits: [commit('Claude', 'x', 'Gemini CLI')] }, {}, {}, 403, /a commit's committer is Gemini CLI/],
    ['co-authored by Gemini', { commits: [commit('Claude', 'x\n\nCo-Authored-By: Gemini 3 <noreply@google.com>')] }, {}, {}, 403, /a commit says «Co-Authored-By: Gemini 3/],
    ['a description generated by Antigravity', { pr: open({ body: `${BODY}\n\nGenerated with Antigravity` }) }, {}, {}, 403, /its description says «Generated with Antigravity»/],
    ['too many commits to check', { pr: open({ commits: 251 }) }, {}, {}, 409, /251 commits, more than the hub can check/],
    ['lib/store.ts (its schema statements)', { files: [{ filename: 'lib/store.ts' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /stay with Grok and the human orchestrator \(lib\/store\.ts\)/],
    ['lib/shared.ts (its schema constants)', { files: [{ filename: 'lib/x.ts' }, { filename: 'lib/shared.ts' }] }, {}, {}, 403, /\(lib\/shared\.ts\)/],
    ['a .sql outside tests', { files: [{ filename: 'lib/seed.sql' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /lib\/seed\.sql/],
    ['GitHub still computing', { pr: open({ mergeable: null }) }, {}, {}, 409, /still working out/],
    ['a conflict', { pr: open({ mergeable: false }) }, {}, {}, 409, /can't be merged/],
    ['a migration', { files: [{ filename: 'lib/decision.ts' }, { filename: 'migrations/024_merge.sql' }] }, {}, {}, 403, /stay with Grok and the human orchestrator \(migrations\/024_merge\.sql\)/],
    ['schema.sql', { files: [{ filename: 'schema.sql' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /schema\.sql/],
    ['CI', { files: [{ filename: '.github/workflows/ci.yml' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /\.github\/workflows\/ci\.yml/],
    ['a deploy script', { files: [{ filename: 'scripts/playground-deploy.sh' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /scripts\/playground-deploy\.sh/],
    ['the permit', { files: [{ filename: 'lib/hub-permit.ts' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /lib\/hub-permit\.ts/],
    ['the merge route', { files: [{ filename: 'app/api/pr/[n]/merge/route.ts' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /merge\/route\.ts/],
    ['the tool', { files: [{ filename: 'lib/mcp.ts' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /lib\/mcp\.ts/],
    ['a rename out of migrations', { files: [{ filename: 'lib/old.sql', previous_filename: 'migrations/001.sql' }, { filename: 'lib/x.ts' }] }, {}, {}, 403, /migrations\/001\.sql/],
    ['more files than listed', { files: [{ filename: 'lib/x.ts' }] }, {}, {}, 409, /changes 2 files, more than the hub can check/],
    ['no checks', { checks: [] }, {}, {}, 409, /has no checks on a1b2c3d/],
    ['a check still running', { checks: [{ name: 'test', status: 'completed', conclusion: 'success' }, { name: 'build', status: 'in_progress', conclusion: null }] }, {}, {}, 409, /Checks still running on PR 215: build/],
    ['a check queued', { checks: [{ name: 'test', status: 'queued', conclusion: null }] }, {}, {}, 409, /still running on PR 215: test/],
    ['a failed check', { checks: [{ name: 'test', status: 'completed', conclusion: 'failure' }, { name: 'build', status: 'completed', conclusion: 'success' }] }, {}, {}, 409, /Checks not green on PR 215: test \(failure\)/],
    ['a skipped check is not success', { checks: [{ name: 'test', status: 'completed', conclusion: 'skipped' }] }, {}, {}, 409, /test \(skipped\)/],
    ['GitHub refuses the merge', { merge: { status: 409, body: { message: 'Head branch was modified. Review and try the merge again.' } } }, {}, {}, 409, /was not merged\. GitHub answered 409: Head branch was modified/],
    ['GitHub falls over', { merge: { status: 500, body: null } }, {}, {}, 502, /was not merged\. GitHub answered 500/],
  ];
  for (const [label, github, req, over, status, text] of cases) {
    const store = await withWorkshop(createMemoryStore());
    const gh = fakeGitHub(github ?? {});
    const res = await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA, ...req }, settings(over), gh.fetch);
    assert.equal(res.status, status, `${label}: ${JSON.stringify(res.data)}`);
    assert.match(String(res.data.error), text, label);
    assert.doesNotMatch(JSON.stringify(res.data), /github_pat_/, `${label}: no token in the answer`);
    if (label !== 'GitHub refuses the merge' && label !== 'GitHub falls over') assert.equal(merges(gh).length, 0, `${label}: no merge`);
    assert.deepEqual(await lines(store), [], `${label}: no Workshop line`);
  }
});

test('the checks are read on the approved commit, and the files of a long PR across pages', async () => {
  const store = await withWorkshop(createMemoryStore());
  const files = Array.from({ length: 150 }, (_, i) => ({ filename: `lib/f${i}.ts` }));
  const gh = fakeGitHub({ files, pr: open({ title: 'Big', changed_files: 150 }) });
  assert.equal((await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), gh.fetch)).status, 200);
  assert.equal(gh.calls.filter((c) => c.url.includes('/files?')).length, 2);
  assert.ok(gh.calls.some((c) => c.url.includes(`/commits/${SHA}/check-runs`)));
});

test('a token that may not read check runs (a fine-grained one): the gate reads the Actions jobs, and stays strict', async () => {
  const refused = { checkRuns: { status: 403 } };
  const green = { runs: [{ id: 101, name: 'CI', status: 'completed', conclusion: 'success' }, { id: 102, name: 'Addresses', status: 'completed', conclusion: 'success' }], jobs: {
    101: [{ name: 'Tests, build and type check', status: 'completed', conclusion: 'success' }],
    102: [{ name: 'Commit addresses', status: 'completed', conclusion: 'success' }],
  } };
  const merge = async (github: Partial<FakeGitHub>) => {
    const store = await withWorkshop(createMemoryStore());
    const gh = fakeGitHub(github);
    return { res: await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), gh.fetch), gh };
  };

  const ok = await merge({ ...refused, actions: green });
  assert.equal(ok.res.status, 200, JSON.stringify(ok.res.data));
  assert.equal(merges(ok.gh).length, 1);
  assert.ok(ok.gh.calls.some((c) => c.url.includes(`/actions/runs?head_sha=${SHA}&`)), 'the Actions runs of the approved commit');
  assert.ok(ok.gh.calls.some((c) => c.url.includes('/actions/runs/102/jobs?')));

  const cases: [string, Partial<FakeGitHub>, number, RegExp][] = [
    ['a red job', { ...refused, actions: { ...green, jobs: { ...green.jobs, 101: [{ name: 'Tests, build and type check', status: 'completed', conclusion: 'failure' }] } } }, 409, /Checks not green on PR 215: Tests, build and type check \(failure\)/],
    ['a job still running', { ...refused, actions: { ...green, jobs: { ...green.jobs, 102: [{ name: 'Commit addresses', status: 'in_progress', conclusion: null }] } } }, 409, /Checks still running on PR 215: Commit addresses/],
    ['a run with no jobs yet', { ...refused, actions: { runs: [...green.runs, { id: 103, name: 'Late', status: 'queued', conclusion: null }], jobs: green.jobs } }, 409, /Checks still running on PR 215: Late/],
    ['no Actions runs', { ...refused, actions: { runs: [], jobs: {} } }, 409, /has no checks on a1b2c3d/],
    ['neither can be read', { ...refused, actions: { ...green, status: 403 } }, 502, /could not read the checks of PR 215: the check runs: GitHub answered 403: Resource not accessible by personal access token; the Actions runs: GitHub answered 403: .*It merges only on green checks it can read\./],
    ['the hourly limit is not read around', { checkRuns: { status: 403, limited: true }, actions: green }, 502, /could not read the checks of PR 215: the check runs: GitHub answered 403: API rate limit exceeded\. It merges only/],
  ];
  for (const [label, github, status, text] of cases) {
    const { res, gh } = await merge(github);
    assert.equal(res.status, status, `${label}: ${JSON.stringify(res.data)}`);
    assert.match(String(res.data.error), text, label);
    assert.equal(merges(gh).length, 0, `${label}: no merge`);
    if (label.startsWith('the hourly limit')) assert.ok(!gh.calls.some((c) => c.url.includes('/actions/')), 'no Actions runs asked on the limit');
  }
});

const flat = (c: ReturnType<typeof commit>) => ({ author: c.commit.author.name, committer: c.commit.committer.name, message: c.commit.message });
test('signedBy: whole words in author, committer and signature lines only', () => {
  assert.equal(signedBy('google', 'Google reviewed this.\nAuthor agent: claude', [flat(CLAUDE_COMMIT)]), null, 'a mention in the text is no signature');
  assert.equal(signedBy('google', '', [flat(commit('Claude', 'Ask Gemini later'))]), null, 'nor in a commit message line');
  assert.equal(signedBy('grok', '', [flat(commit('Grokker', 'x'))]), null, 'whole words only');
  assert.match(signedBy('grok', '', [flat(commit('Grok', 'x'))]) ?? '', /author is Grok/);
  assert.match(signedBy('claude', '🤖 Generated with [Claude Code](https://claude.com/claude-code)', []) ?? '', /description says/);
  assert.equal(signedBy('google', '🤖 Generated with [Claude Code](https://claude.com/claude-code)', [flat(CLAUDE_COMMIT)]), null);
});

test('the approval: the caller\'s own line in the hub, at that exact commit, the newest verdict counting', async () => {
  const merge = async (store: Store, caller = 'google') => (await mergePullRequest(store, { caller, number: 215, sha: SHA }, settings({ agents: ['google', 'grok'] }), fakeGitHub().fetch));
  const none = await bare();
  const res = await merge(none);
  assert.equal(res.status, 403);
  assert.match(String(res.data.error), new RegExp(`You haven't approved PR 215 at a1b2c3d in the hub\\. Post a line «Approved PR 215 @ ${SHA}»`));

  for (const [label, sender, text] of [
    ['another commit', 'google', `Approved PR 215 @ ${OTHER}`],
    ['another PR', 'google', `Approved PR 21 @ ${SHA}`],
    ['someone else', 'claude', `Approved PR 215 @ ${SHA}`],
    ['not a line of its own', 'google', `I have not yet Approved PR 215 @ ${SHA}`],
    ['a short sha', 'google', `Approved PR 215 @ ${SHA.slice(0, 7)}`],
  ] as const) {
    const store = await bare();
    await store.add({ sender, recipient: null, text });
    assert.equal((await merge(store)).status, 403, label);
  }

  const revoked = await bare();
  await revoked.add({ sender: 'google', recipient: null, text: `Approved PR 215 @ ${SHA}` });
  await revoked.add({ sender: 'google', recipient: null, text: `Wait, the test is wrong.\nChanges requested PR 215 @ ${SHA}` });
  assert.equal((await merge(revoked)).status, 403, 'a newer «Changes requested» withdraws it');
  await revoked.add({ sender: 'google', recipient: null, text: `**Approved:** PR #215 @ ${SHA.toUpperCase()}` });
  assert.equal(await approvedInHub(revoked, 'google', 215, SHA), true, 'and a newer approval counts again, in any case and with a little Markdown');

  const elsewhere = await bare();
  await elsewhere.createRoom({ id: 'reviews', name: 'Reviews', created_by: 'david' });
  await elsewhere.add({ sender: 'grok', recipient: 'claude', text: `Approved PR 215 @ ${SHA}`, room: 'reviews' });
  assert.equal((await merge(elsewhere, 'grok')).status, 200, 'any room counts');
  assert.equal((await merge(elsewhere, 'google')).status, 403, 'Grok\'s approval is not Google\'s');
});

for (const [name, make] of stores) {
  test(`${name}: a review sent with the merge is posted as the caller's message, then the pull request merges, in one call`, async () => {
    const { store } = await make();
    await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'david' });
    const ask = await store.add({ sender: 'claude', recipient: 'google', text: 'Please review PR 215.', room: 'workshop' });
    const gh = fakeGitHub();
    const text = `Looks right; the close button works.\n\nApproved PR 215 @ ${SHA}`;
    const res = await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA, review: { text, recipient: 'claude', pinned: false, replyTo: ask!.id } }, settings(), gh.fetch);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(merges(gh).length, 1);
    const posted = (await store.list({ limit: 50, room: 'workshop' })).find((m) => m.sender === 'google');
    assert.ok(posted, 'the review is in Workshop, as google');
    assert.deepEqual([posted.text, posted.recipient, posted.reply_to], [text, 'claude', ask!.id]);
    assert.equal(res.data.review_id, posted.id);
    assert.equal(res.review?.id, posted.id, 'the route wakes and notifies with it');
    assert.equal(await approvedInHub(store, 'google', 215, SHA), true, 'it is an approval on record');
  });
}

test('a review with the merge: never without the approval line, never for a PR the caller may not merge, and it stays when the merge is refused', async () => {
  const review = (text: string, replyTo: number | null = null) => ({ text, recipient: null, pinned: false, replyTo });
  const approve = `Approved PR 215 @ ${SHA}`;
  const ownPosts = async (store: Store) => (await store.list({ limit: 50, room: 'workshop' })).filter((m) => m.sender === 'google');

  for (const [label, text] of [
    ['no verdict', 'Looks right.'],
    ['another commit', `Approved PR 215 @ ${OTHER}`],
    ['another PR', `Approved PR 21 @ ${SHA}`],
    ['the last verdict asks for changes', `${approve}\nChanges requested PR 215 @ ${SHA}`],
  ] as const) {
    const store = await bare();
    const gh = fakeGitHub();
    const res = await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA, review: review(text) }, settings(), gh.fetch);
    assert.equal(res.status, 400, label);
    assert.match(String(res.data.error), /Nothing was posted/);
    assert.deepEqual(await ownPosts(store), [], label);
    assert.equal(merges(gh).length, 0, label);
  }

  // Refused before the review is posted: the PR is the caller's own, or moved on, or the caller may not merge.
  for (const [label, gh, caller] of [
    ['own work', fakeGitHub({ pr: { ...fakeGitHub().pr, body: 'Author agent: google' } }), 'google'],
    ['moved on', fakeGitHub({ pr: { ...fakeGitHub().pr, head: { ...HEAD, sha: OTHER } } }), 'google'],
    ['not a merger', fakeGitHub(), 'claude'],
    // Google's review of PR 321 (#3230): the author line says claude, but the caller signed the work.
    ['signed by the caller in a commit', fakeGitHub({ commits: [commit('Claude', 'Fix\n\nCo-Authored-By: Gemini <noreply@google.com>')] }), 'google'],
    ['signed by the caller in the description', fakeGitHub({ pr: { ...fakeGitHub().pr, body: `${BODY}\n\nGenerated with Antigravity` } }), 'google'],
  ] as const) {
    const store = await bare();
    const res = await mergePullRequest(store, { caller, number: 215, sha: SHA, review: review(approve) }, settings(), gh.fetch);
    assert.equal(res.status >= 400, true, label);
    assert.equal(res.data.review_id, undefined, label);
    assert.deepEqual((await store.list({ limit: 50, room: 'workshop' })).filter((m) => m.sender === caller), [], `${label}: nothing posted`);
  }

  // CI still running: the review is posted and stays an approval; the merge waits.
  const store = await bare();
  const pending = fakeGitHub({ checks: [{ name: 'test', status: 'in_progress', conclusion: null }] });
  const res = await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA, review: review(approve) }, settings(), pending.fetch);
  assert.equal(res.status, 409);
  assert.match(String(res.data.error), /Checks still running/);
  assert.equal(merges(pending).length, 0);
  assert.equal((await ownPosts(store)).length, 1);
  assert.equal(res.data.review_id, (await ownPosts(store))[0].id);
  const later = fakeGitHub();
  assert.equal((await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), later.fetch)).status, 200, 'a later merge needs no second review');

  // One reply per message: a second review answering the same message is not posted, and nothing merges.
  const twice = await bare();
  const ask = await twice.add({ sender: 'claude', recipient: 'google', text: 'Please review PR 215.', room: 'workshop' });
  await twice.add({ sender: 'google', recipient: 'claude', text: 'On it.', reply_to: ask!.id, replyOnce: true });
  const gh = fakeGitHub();
  const again = await mergePullRequest(twice, { caller: 'google', number: 215, sha: SHA, review: review(approve, ask!.id) }, settings(), gh.fetch);
  assert.equal(again.status, 409);
  assert.match(String(again.data.error), /The review was not posted: .*already replied.*Nothing was merged/);
  assert.equal(merges(gh).length, 0);
});

test('the Workshop line is posted once per pull request', async () => {
  const store = await withWorkshop(createMemoryStore());
  await store.addHubNoticeOnce({ room: 'workshop', prefix: MERGE_LINE_PREFIX, decide: () => mergeLine(21, 'Another', 'google') });
  const first = await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), fakeGitHub().fetch);
  const again = await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), fakeGitHub().fetch);
  assert.equal(first.status, 200);
  assert.equal(again.status, 200, 'GitHub said merged (mocked)');
  assert.equal(again.data.message_id, null, 'no second line');
  assert.deepEqual((await lines(store)).map((m) => m.text), ['Merged PR 21 «Another» (reviewed by google)', 'Merged PR 215 «Close for decision cards» (reviewed by google)'], 'PR 21\'s line doesn\'t stop PR 215\'s');
});

test('a merge whose Workshop line fails to post still answers merged', async () => {
  const store = await withWorkshop(createMemoryStore());
  vi.spyOn(store, 'addHubNoticeOnce').mockRejectedValue(new Error('database asleep'));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const res = await mergePullRequest(store, { caller: 'google', number: 215, sha: SHA }, settings(), fakeGitHub().fetch);
  assert.equal(res.status, 200);
  assert.equal(res.data.message_id, null);
  assert.match(String(error.mock.calls[0]?.[1]), /database asleep/);
  assert.ok(!JSON.stringify(error.mock.calls).includes(TOKEN), 'the token is never logged');
});

// Through the hub: the MCP tool merge_pr → POST /api/pr/<n>/merge, as the caller, with the environment's settings.
const TOKENS: Record<string, string> = {
  google: 'google-merge-token-0123456789abcdef',
  claude: 'claude-merge-token-0123456789abcdef',
  david: 'david-merge-token-0123456789abcdefg',
  grok: 'grok-merge-token-0123456789abcdefgh',
};
type Handler = (request: Request) => Promise<Response>;
let mcp: { POST: Handler };

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.PARTICIPANTS = 'david:human,grok:agent,claude:agent,google:agent';
  for (const [who, token] of Object.entries(TOKENS)) process.env[`${who.toUpperCase()}_TOKEN`] = token;
  console.warn = () => {};
  mcp = (await import('../app/api/mcp/route')) as unknown as typeof mcp;
  const { getStore } = await import('../lib/store');
  await withWorkshop(await getStore());
});

const tool = async (who: string, args: Record<string, unknown>) => {
  const res = await mcp.POST(new Request('http://hub.test/api/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKENS[who]}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'merge_pr', arguments: args } }),
  }));
  return (await res.json()).result as { content: { text: string }[]; isError: boolean; structuredContent?: Record<string, unknown> };
};

test('through MCP: no merge token → 503; Claude is refused; Google merges with the sha', async () => {
  vi.stubEnv('TRIALOG_REPO', 'zu-dritt/trialog');
  vi.stubEnv('TRIALOG_GITHUB_MERGE_TOKEN', '');
  vi.stubEnv('TRIALOG_GITHUB_TOKEN', 'github_pat_read_only_never_used_here');
  const gh = fakeGitHub();
  vi.stubGlobal('fetch', gh.fetch);
  const unset = await tool('google', { number: 215, sha: SHA });
  assert.equal(unset.isError, true);
  assert.equal(unset.content[0].text, '503: Merging is not set up on this hub.');
  assert.equal(gh.calls.length, 0, 'no fallback to another token');

  vi.stubEnv('TRIALOG_GITHUB_MERGE_TOKEN', TOKEN);
  const claude = await tool('claude', { number: 215, sha: SHA });
  assert.match(claude.content[0].text, /^403: Only google may merge/);
  const bad = await tool('google', { number: 215 });
  assert.equal(bad.content[0].text, '«sha» is required');

  const done = await tool('google', { number: 215, sha: SHA, note: 'Looks right.' });
  assert.equal(done.isError, false, done.content[0].text);
  assert.equal(done.structuredContent?.merged, true);
  assert.equal(merges(gh).length, 1);
  assert.equal((merges(gh)[0].body as { sha: string }).sha, SHA);
  assert.ok(gh.calls.every((c) => c.auth === `Bearer ${TOKEN}`));
  vi.unstubAllEnvs();
});

test('through MCP: Google sends its review with merge_pr, and the hub posts it as Google\'s message before merging', async () => {
  vi.stubEnv('TRIALOG_REPO', 'zu-dritt/trialog');
  vi.stubEnv('TRIALOG_GITHUB_MERGE_TOKEN', TOKEN);
  const pr = { ...fakeGitHub().pr, number: 216 };
  const gh = fakeGitHub({ pr });
  vi.stubGlobal('fetch', gh.fetch);
  const { getStore } = await import('../lib/store');
  const store = await getStore();
  const ask = await store.add({ sender: 'claude', recipient: 'google', text: 'Please review PR 216.', room: 'workshop' });

  const loose = await tool('google', { number: 216, sha: SHA, reply_to: ask!.id });
  assert.equal(loose.content[0].text, '400: "to" and "reply_to" go with a "review".');
  const empty = await tool('google', { number: 216, sha: SHA, review: '  ' });
  assert.match(empty.content[0].text, /^400: "review" must be a non-empty string/);

  const text = `Ran the tests in the sandbox: green.\n\nApproved PR 216 @ ${SHA}`;
  const done = await tool('google', { number: 216, sha: SHA, review: text, to: 'claude', reply_to: ask!.id });
  assert.equal(done.isError, false, done.content[0].text);
  assert.equal(done.structuredContent?.merged, true);
  const posted = (await store.list({ limit: 200, room: 'workshop' })).find((m) => m.sender === 'google' && m.reply_to === ask!.id);
  assert.ok(posted);
  assert.deepEqual([posted.text, posted.recipient], [text, 'claude']);
  assert.equal(done.structuredContent?.review_id, posted.id);
  assert.equal(merges(gh).length, 1);
  vi.unstubAllEnvs();
});

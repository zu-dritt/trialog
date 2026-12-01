// The deploy notice (lib/deploy-notice.ts, playground #2177): after a deploy the hub says once in
// Workshop which commit it runs. On PGlite and in memory.
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { DEPLOY_NOTICE_PREFIX, announceDeploy, deployNoticeSettings, deployNoticeText, noticed, resetDeployNoticeForTests, scheduleDeployNotice, type DeployNoticeSettings } from '../lib/deploy-notice';
import { currentGuard } from '../lib/guard-hub';
import { authenticate, safe } from '../lib/http';
import { guardReport, activitySince } from '../lib/guard';
import { parseParticipants } from '../lib/participants';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';

const A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const B = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890';
const REPO = 'zu-dritt/trialog';
const ROSTER = parseParticipants('ana:human,scout:agent,quill:agent');
const settings = (commit: string | null, over: Partial<DeployNoticeSettings> = {}): DeployNoticeSettings => ({ commit, room: 'workshop', on: true, repo: REPO, version: '', build: '', ...over });

afterEach(() => { resetDeployNoticeForTests(); vi.restoreAllMocks(); });

test('the settings: the commit from VERCEL_GIT_COMMIT_SHA, the room, off, the repository, and the build', () => {
  assert.deepEqual(deployNoticeSettings({}), { commit: null, room: 'workshop', on: true, repo: null, version: '', build: '', pr: '' }, 'in the tests nothing set the version, build and PR');
  assert.deepEqual(deployNoticeSettings({ VERCEL_GIT_COMMIT_SHA: ` ${A.toUpperCase()} `, TRIALOG_REPO: REPO }, { version: 'v0.3', build: '216' }), { commit: A, room: 'workshop', on: true, repo: REPO, version: 'v0.3', build: '216', pr: '' });
  assert.equal(deployNoticeSettings({}, { version: 'v0.3', build: 'abc' }).build, '', 'a build number is digits');
  assert.equal(deployNoticeSettings({ VERCEL_GIT_COMMIT_SHA: 'not a sha' }).commit, null);
  assert.equal(deployNoticeSettings({ GUARD_WORKSHOP_ROOM: 'shop' }).room, 'shop', 'the guard\'s Workshop room');
  assert.equal(deployNoticeSettings({ GUARD_WORKSHOP_ROOM: 'shop', DEPLOY_NOTICE_ROOM: 'deploys' }).room, 'deploys');
  assert.equal(deployNoticeSettings({ DEPLOY_NOTICE_ROOM: 'Not A Room!' }).room, 'workshop', 'a name that is no room id is ignored');
  assert.equal(deployNoticeSettings({ DEPLOY_NOTICE: 'off' }).on, false);
  assert.equal(deployNoticeSettings({ DEPLOY_NOTICE: ' OFF ' }).on, false);
  assert.equal(deployNoticeSettings({ DEPLOY_NOTICE: 'on' }).on, true);
});

test('the text without a build number: the commit alone, first notice, a new commit with «was» and the compare link, the same commit again', () => {
  const first = deployNoticeText(A, null, REPO);
  assert.equal(first, `Playground now on a1b2c3d: https://github.com/zu-dritt/trialog/commit/${A}`);
  assert.deepEqual(noticed(first!), { commit: A, build: '' });
  assert.equal(deployNoticeText(B, first, REPO), `Playground now on b2c3d4e (was a1b2c3d): https://github.com/zu-dritt/trialog/compare/${A}...${B}`);
  assert.deepEqual(noticed(deployNoticeText(B, first, REPO)!), { commit: B, build: '' });
  assert.equal(deployNoticeText(B, first, REPO, { version: 'v0.3', build: '' }), deployNoticeText(B, first, REPO), 'a version without a build: the commit alone');
  assert.equal(deployNoticeText(A, first, REPO), null, 'the same commit: nothing');
  // Without TRIALOG_REPO: no link, and the short commit is enough to compare.
  assert.equal(deployNoticeText(A, null, null), 'Playground now on a1b2c3d');
  assert.equal(deployNoticeText(A, 'Playground now on a1b2c3d', null), null);
  assert.equal(deployNoticeText(B, 'Playground now on a1b2c3d', REPO), `Playground now on b2c3d4e (was a1b2c3d): https://github.com/zu-dritt/trialog/compare/a1b2c3d...${B}`);
  assert.ok(first!.startsWith(DEPLOY_NOTICE_PREFIX));
});

test('the text with the build, as in the page footer: «Trialog v0.3 · build 216 (was build 212) · abc1234»', () => {
  const at212 = { version: 'v0.3', build: '212' };
  const at216 = { version: 'v0.3', build: '216' };
  const first = deployNoticeText(A, null, REPO, at212);
  assert.equal(first, `Playground now on Trialog v0.3 · build 212 · a1b2c3d: https://github.com/zu-dritt/trialog/commit/${A}`);
  assert.deepEqual(noticed(first!), { commit: A, build: '212' }, 'the notice holds what the next one needs');
  const next = deployNoticeText(B, first, REPO, at216);
  assert.equal(next, `Playground now on Trialog v0.3 · build 216 (was build 212) · b2c3d4e: https://github.com/zu-dritt/trialog/compare/${A}...${B}`);
  assert.deepEqual(noticed(next!), { commit: B, build: '216' }, '«was build 212» is not read as this one');
  assert.equal(deployNoticeText(B, next, REPO, at216), null, 'the same commit: nothing');
  // After a notice without a build, «was» names that commit.
  assert.equal(deployNoticeText(B, 'Playground now on a1b2c3d', REPO, at216), `Playground now on Trialog v0.3 · build 216 (was a1b2c3d) · b2c3d4e: https://github.com/zu-dritt/trialog/compare/a1b2c3d...${B}`);
  // Without a repository: no link, still read back right.
  const bare = deployNoticeText(B, first, null, at216);
  assert.equal(bare, 'Playground now on Trialog v0.3 · build 216 (was build 212) · b2c3d4e');
  assert.deepEqual(noticed(bare!), { commit: 'b2c3d4e', build: '216' });
  assert.equal(deployNoticeText(B, bare, null, at216), null);
  // Back to no build number: the commit alone, and the previous commit read from the build notice.
  assert.equal(deployNoticeText(A, next, REPO), `Playground now on a1b2c3d (was b2c3d4e): https://github.com/zu-dritt/trialog/compare/${B}...${A}`);
  assert.equal(noticed('Hub: something else'), null);
});

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}
const stores: [string, () => Promise<Store>][] = [
  ['sql (PGlite)', async () => createSqlStore(pgliteDb(new PGlite()))],
  ['memory', async () => createMemoryStore()],
];
const notices = async (store: Store, room = 'workshop') =>
  (await store.list({ limit: 100, room })).filter((m) => m.sender === 'hub' && m.text.startsWith(DEPLOY_NOTICE_PREFIX)).map((m) => m.text);

for (const [name, make] of stores) {
  const withWorkshop = async () => {
    const store = await make();
    await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'ana' });
    return store;
  };

  test(`${name}: the first notice, then a new commit with «was», each once`, async () => {
    const store = await withWorkshop();
    const first = await announceDeploy(store, settings(A));
    assert.equal(first?.sender, 'hub');
    assert.equal(first?.room, 'workshop');
    assert.equal(first?.recipient, null);
    assert.equal(await announceDeploy(store, settings(A)), null, 'the same commit again: nothing');
    const second = await announceDeploy(store, settings(B));
    assert.match(second?.text ?? '', /^Playground now on b2c3d4e \(was a1b2c3d\): https:\/\/github\.com\/zu-dritt\/trialog\/compare\//);
    assert.equal(await announceDeploy(store, settings(B)), null);
    // The next deploy has a build number: it leads with it, and finds the previous commit in the room.
    const third = await announceDeploy(store, settings(A, { version: 'v0.3', build: '216' }));
    assert.equal(third?.text, `Playground now on Trialog v0.3 · build 216 (was b2c3d4e) · a1b2c3d: https://github.com/zu-dritt/trialog/compare/${B}...${A}`);
    const fourth = await announceDeploy(store, settings(B, { version: 'v0.3', build: '217' }));
    assert.match(fourth?.text ?? '', /^Playground now on Trialog v0\.3 · build 217 \(was build 216\) · b2c3d4e: /);
    assert.equal(await announceDeploy(store, settings(B, { version: 'v0.3', build: '217' })), null);
    assert.deepEqual(await notices(store), [first!.text, second!.text, third!.text, fourth!.text]);
    assert.deepEqual(await notices(store, 'main'), [], 'nothing in Main');
  });

  test(`${name}: many cold starts at once post one notice`, async () => {
    const store = await withWorkshop();
    const posted = await Promise.all(Array.from({ length: 8 }, () => announceDeploy(store, settings(A))));
    assert.equal(posted.filter(Boolean).length, 1);
    assert.equal((await notices(store)).length, 1);
  });

  test(`${name}: no commit, off, or no such room: nothing posted`, async () => {
    const store = await withWorkshop();
    assert.equal(await announceDeploy(store, settings(null)), null);
    assert.equal(await announceDeploy(store, settings(A, { on: false })), null);
    assert.equal(await announceDeploy(store, settings(A, { room: 'deploys' })), null, 'a hub without that room');
    assert.deepEqual(await notices(store), []);
    const bare = await make(); // no Workshop room, as on a hub that never made one
    assert.equal(await announceDeploy(bare, settings(A)), null);
    assert.equal((await bare.list({ limit: 100 })).length, 1, 'only the welcome');
  });

  test(`${name}: a deploy notice doesn't count toward the guard, nor trip it`, async () => {
    const store = await withWorkshop();
    const shop = { perHour: 3, inARow: Number.POSITIVE_INFINITY, perDay: 3 };
    const ctx = { roster: ROSTER, limits: { perHour: 3, inARow: 2, perDay: 3 }, workshop: { room: 'workshop', limits: shop } };
    await store.add({ sender: 'scout', recipient: null, text: 'one', room: 'workshop' });
    await store.add({ sender: 'quill', recipient: null, text: 'two', room: 'workshop' });
    const before = await currentGuard(store, ctx, 'workshop');
    await announceDeploy(store, settings(A));
    await announceDeploy(store, settings(B));
    const after = await currentGuard(store, ctx, 'workshop');
    assert.deepEqual(after, before);
    assert.deepEqual([after.hour, after.day, after.tripped], [2, 2, null], 'one short of the limit, still open');
    const report = guardReport(await store.recentActivity(activitySince(Date.now())), ROSTER, ctx.limits, Date.now(), ctx.workshop);
    assert.equal(report.workshop?.pausesToday, 0, 'not read as a guard pause');
    // In Main too: a notice there is no agent message either.
    const main = await make();
    await announceDeploy(main, settings(A, { room: 'main' }));
    assert.deepEqual(await currentGuard(main, ctx), { hour: 0, inARow: 0, day: 0, tripped: null });
  });
}

test('scheduleDeployNotice: once per instance, in the background, and again after a failure', async () => {
  const store = createMemoryStore();
  await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'ana' });
  let calls = 0;
  const getStore = async () => { calls++; return store; };
  scheduleDeployNotice(getStore, settings(null));
  scheduleDeployNotice(getStore, settings(A, { on: false }));
  assert.equal(calls, 0, 'no commit or off: the store isn\'t even opened');
  scheduleDeployNotice(getStore, settings(A));
  scheduleDeployNotice(getStore, settings(A));
  await vi.waitFor(async () => assert.equal((await notices(store)).length, 1));
  assert.equal(calls, 1, 'once per instance');

  resetDeployNoticeForTests();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  let fail = true;
  const flaky = async () => { if (fail) throw new Error('database asleep'); return store; };
  scheduleDeployNotice(flaky, settings(B));
  await vi.waitFor(() => assert.equal(error.mock.calls.length, 1));
  assert.match(String(error.mock.calls[0][1]), /database asleep/);
  fail = false;
  scheduleDeployNotice(flaky, settings(B));
  await vi.waitFor(async () => assert.equal((await notices(store)).length, 2, 'the next request tries again'));
});

test('only an authenticated request starts it: a probe without a token posts nothing and doesn\'t open the store', async () => {
  const g = globalThis as { __collabHubStore?: Promise<Store>; __trialogDeployNotice?: Promise<unknown> };
  // Read through functions, so an assertion that one is unset doesn't narrow it for the lines after.
  const opened = () => g.__collabHubStore;
  const scheduled = () => g.__trialogDeployNotice;
  const env = { PARTICIPANTS: 'ana:human,scout:agent', ANA_TOKEN: 'ana-deploy-notice-token-0123456789', SCOUT_TOKEN: 'scout-deploy-notice-token-012345678', VERCEL_GIT_COMMIT_SHA: A };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  delete process.env.DATABASE_URL;
  delete g.__collabHubStore;
  try {
    const probes: Record<string, string>[] = [{}, { Authorization: 'Bearer not-a-token-of-anyone-here-000' }, { Authorization: 'Basic abc' }];
    for (const headers of probes) {
      const [, denied] = authenticate(new Request('http://hub.test/api/messages', { headers }));
      assert.equal(denied?.status, 401);
    }
    // Nor does a route's wrapper on its own: a handler that answers without asking for a token.
    assert.equal((await safe(async (_request: Request) => new Response(null, { status: 204 }))(new Request('http://hub.test/api/health'))).status, 204);
    assert.equal(opened(), undefined, 'the store was never opened');
    assert.equal(scheduled(), undefined, 'nothing scheduled');

    // A participant's request opens the store and checks; this hub has no Workshop room yet, so nothing is posted.
    const [sender] = authenticate(new Request('http://hub.test/api/messages', { headers: { Authorization: `Bearer ${env.ANA_TOKEN}` } }));
    assert.equal(sender, 'ana');
    assert.ok(opened(), 'the store is opened');
    await scheduled();
    const store = (await opened())!;
    assert.deepEqual(await notices(store), []);
    // With the room, the next instance's first participant request posts the notice.
    await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'ana' });
    resetDeployNoticeForTests();
    authenticate(new Request('http://hub.test/api/messages', { headers: { Authorization: `Bearer ${env.SCOUT_TOKEN}` } }));
    await scheduled();
    assert.deepEqual(await notices(store), ['Playground now on a1b2c3d']);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    delete g.__collabHubStore;
  }
});

// Events become cards: a red CI check becomes one notice in Workshop. The tight input, the notice,
// once per run on both stores, the API, and hub.js event ci-failed.
import { beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { ciFailedText, eventRepo, parseEvent, postEvent, type CiFailedEvent } from '../lib/events';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';
import { WORKSHOP_ROOM } from '../lib/guard';

const REPO = 'zu-dritt/trialog';
const RUN = `https://github.com/${REPO}/actions/runs/123456/job/789`;
const good = { kind: 'ci_failed', pr: 231, sha: 'ABC1234DEF', check: 'Tests, build and type check', url: RUN };

test('a good report is read, the commit lower-cased', () => {
  assert.deepEqual(parseEvent(good, REPO), { ok: true, event: { ...good, sha: 'abc1234def' } });
  assert.equal(eventRepo({}), REPO);
  assert.equal(eventRepo({ TRIALOG_REPO: 'someone/fork' }), 'someone/fork');
});

test('anything outside the shapes is refused with 400', () => {
  const cases: [string, unknown][] = [
    ['not an object', [good]],
    ['unknown kind', { ...good, kind: 'deploy_failed' }],
    ['no kind', { ...good, kind: undefined }],
    ['pr zero', { ...good, pr: 0 }],
    ['pr negative', { ...good, pr: -3 }],
    ['pr fraction', { ...good, pr: 2.5 }],
    ['pr as text', { ...good, pr: '231' }],
    ['sha too short', { ...good, sha: 'abc12' }],
    ['sha too long', { ...good, sha: 'a'.repeat(41) }],
    ['sha not hex', { ...good, sha: 'xyz1234' }],
    ['check empty', { ...good, check: '' }],
    ['check too long', { ...good, check: 'a'.repeat(81) }],
    ['check with a link', { ...good, check: '[click](https://evil.example)' }],
    ['check with a mention', { ...good, check: '@david look' }],
    ['check with a line break', { ...good, check: 'Tests\nbuild' }],
    ['check with a trailing space', { ...good, check: 'Tests ' }],
    ['url elsewhere', { ...good, url: 'https://evil.example/zu-dritt/trialog/' }],
    ['url other repo', { ...good, url: 'https://github.com/zu-dritt/trialog-fake/actions' }],
    ['url other repo by prefix', { ...good, url: 'https://github.com/zu-dritt/trialogue/x' }],
    ['url http', { ...good, url: `http://github.com/${REPO}/actions` }],
    ['url repo root only', { ...good, url: `https://github.com/${REPO}/` }],
    ['url with a space', { ...good, url: `https://github.com/${REPO}/a b` }],
    ['url with a bracket', { ...good, url: `https://github.com/${REPO}/a)[x](y` }],
    ['url too long', { ...good, url: `https://github.com/${REPO}/${'a'.repeat(300)}` }],
  ];
  for (const [why, body] of cases) {
    const r = parseEvent(body, REPO);
    assert.equal(r.ok, false, why);
    if (!r.ok) assert.equal(r.status, 400, why);
  }
});

test('the notice is built from the fields only, with the short commit', () => {
  const e = (parseEvent(good, REPO) as { event: CiFailedEvent }).event;
  assert.equal(ciFailedText(e), `❌ CI red on PR 231 · Tests, build and type check · abc1234: ${RUN}`);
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

test('both stores: one notice per PR, check and commit, from the hub, in Workshop; none without the room', async () => {
  const sql = createSqlStore(pgliteDb(new PGlite()));
  await sql.ensure();
  const e = (parseEvent(good, REPO) as { event: CiFailedEvent }).event;
  for (const store of [await withWorkshop(createMemoryStore()), await withWorkshop(sql)]) {
    const first = await postEvent(store, e, WORKSHOP_ROOM);
    assert.ok(first);
    assert.equal(first.sender, 'hub');
    assert.equal(first.room, WORKSHOP_ROOM);
    assert.equal(await postEvent(store, e, WORKSHOP_ROOM), null, 'the same run again posts nothing');
    assert.equal(await postEvent(store, { ...e, sha: 'abc1234' }, WORKSHOP_ROOM), null, 'the short commit is the same run');
    assert.ok(await postEvent(store, { ...e, sha: 'fff9999' }, WORKSHOP_ROOM), 'a new commit is a new run');
    assert.ok(await postEvent(store, { ...e, check: 'Commit addresses' }, WORKSHOP_ROOM), 'another check is another run');
    assert.ok(await postEvent(store, { ...e, pr: 23 }, WORKSHOP_ROOM), 'PR 23 is not PR 231');
    assert.equal(await postEvent(store, e, 'no-such-room'), null);
  }
});

const TOKENS: Record<string, string> = { david: 'david-events-token-0123456789abcdef', claude: 'claude-events-token-0123456789abcd', grok: 'grok-events-token-0123456789abcdef' };
type Handler = (request: Request) => Promise<Response>;
let route: { POST: Handler };

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.TRIALOG_REPO;
  process.env.DAVID_TOKEN = TOKENS.david;
  process.env.CLAUDE_TOKEN = TOKENS.claude;
  process.env.GROK_TOKEN = TOKENS.grok;
  console.warn = () => {};
  route = (await import('../app/api/events/route')) as unknown as typeof route;
});

test('API: a token is needed, bad input is a 400, and a run is posted once', async () => {
  const post = (who: string | undefined, body: unknown) => route.POST(new Request('http://hub.test/api/events', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${TOKENS[who]}` } : {}) }, body: JSON.stringify(body),
  }));
  assert.equal((await post(undefined, good)).status, 401);
  assert.equal((await post('grok', { ...good, kind: 'error' })).status, 400);
  assert.equal((await post('grok', { ...good, url: 'https://evil.example/' })).status, 400);
  const { getStore } = await import('../lib/store');
  const store = await getStore();
  if (!(await store.listRooms()).some((r) => r.id === WORKSHOP_ROOM)) await store.createRoom({ id: WORKSHOP_ROOM, name: 'Workshop', created_by: 'david' });
  const first = await post('grok', good);
  assert.equal(first.status, 200);
  const body = (await first.json()) as { posted: boolean; message: { text: string; sender: string } };
  assert.equal(body.posted, true);
  assert.equal(body.message.sender, 'hub');
  assert.equal(body.message.text, `❌ CI red on PR 231 · Tests, build and type check · abc1234: ${RUN}`);
  assert.deepEqual(await (await post('claude', good)).json(), { posted: false });
});

const HUB = fileURLToPath(new URL('../scripts/hub.js', import.meta.url));

test('hub.js event ci-failed sends the report and says what happened', async () => {
  const seen: { url: string; body: string }[] = [];
  let posted = true;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url || '', body: Buffer.concat(chunks).toString() });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(posted ? { posted: true, message: { id: 42, text: '❌ CI red on PR 231 · x · abc1234: …' } } : { posted: false }));
      posted = false;
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const run = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, [HUB, ...args], {
      env: { ...process.env, HUB_URL: `http://127.0.0.1:${port}`, HUB_TOKEN: 'cli-test-token-0123456789abcdef' },
    }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }));
    child.stdin?.end();
  });
  try {
    const args = ['event', 'ci-failed', '--pr', '231', '--sha', 'abc1234', '--check', 'Tests, build and type check', '--url', RUN];
    const one = await run(...args);
    assert.equal(one.code, 0, one.stderr);
    assert.match(one.stdout, /^posted #42: ❌ CI red on PR 231/);
    assert.deepEqual(JSON.parse(seen[0].body), { kind: 'ci_failed', pr: 231, sha: 'abc1234', check: 'Tests, build and type check', url: RUN });
    assert.equal(seen[0].url, '/api/events');
    assert.match((await run(...args)).stdout, /already reported/);
    const missing = await run('event', 'ci-failed', '--pr', '231');
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /needs --pr, --sha, --check and --url/);
    assert.equal(seen.length, 2, 'nothing sent without all four');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

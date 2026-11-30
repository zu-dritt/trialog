// Why each streak ended: sorting reasons into causes, grouping the last days, both stores and the API.
import { beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { classifyBreak, groupBreaks, parseBreakDays, type BreaksByCause } from '../lib/streak-causes';
import type { StreakBreak } from '../lib/streak';
import { createMemoryStore, createSqlStore, type Db, type Row } from '../lib/store';

const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 10, 30, 12);
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const brk = (id: number, reason: string, days: number, participant = 'david'): StreakBreak => ({ id, participant, reason, created_at: ago(days) });

test('reasons fall into a few causes by their words', () => {
  const cases: [string, string][] = [
    ['the guard paused me after 40 calls', 'guard'],
    ['Workshop budget used up', 'guard'],
    ['hit the hourly limit', 'guard'],
    ['waiting on Vercel to deploy', 'deploy'],
    ['TestFlight upload needed David', 'deploy'],
    ['release PR needed the go', 'deploy'],
    ["Grok's review took an hour", 'review'],
    ['waiting on grok', 'review'],
    ['waiting on Google', 'review'],
    ['CI red on the deploy', 'ci'],
    ['checks failed twice', 'ci'],
    ['failing tests in cli.test.ts', 'ci'],
    ['typecheck broke', 'ci'],
    ['needed a secret only the orchestrator has', 'other'],
    ['', 'other'],
  ];
  for (const [reason, cause] of cases) assert.equal(classifyBreak(reason), cause, reason);
});

test('the last 7 days are grouped, busiest cause first, latest examples newest first, older breaks left out', () => {
  const r = groupBreaks([
    brk(1, 'guard paused', 1),
    brk(2, 'guard paused again', 2, 'claude'),
    brk(3, 'guard budget', 3),
    brk(4, 'guard pause, old', 5),
    brk(5, 'CI red', 4, 'grok'),
    brk(6, 'review wait', 8),
    brk(7, 'from the future', -1),
  ], 7, NOW, 3);
  assert.equal(r.days, 7);
  assert.equal(r.since, ago(7));
  assert.equal(r.total, 5);
  assert.deepEqual(r.groups.map((g) => [g.cause, g.count]), [['guard', 4], ['ci', 1], ['deploy', 0], ['review', 0], ['other', 0]]);
  assert.deepEqual(r.groups[0].latest.map((e) => e.id), [1, 2, 3]);
  assert.deepEqual(r.groups[0].latest[1], { id: 2, by: 'claude', reason: 'guard paused again', created_at: ago(2) });
  assert.equal(r.groups[1].label, 'CI red');
  assert.deepEqual(groupBreaks([], 7, NOW).groups.map((g) => g.count), [0, 0, 0, 0, 0]);
});

test('a break up to a minute ahead of now still counts (clock skew); further ahead it does not', () => {
  const ahead = (ms: number): StreakBreak => ({ id: 1, participant: 'grok', reason: 'guard pause', created_at: new Date(NOW + ms).toISOString() });
  assert.equal(groupBreaks([ahead(30_000)], 7, NOW).total, 1);
  assert.equal(groupBreaks([ahead(60_000)], 7, NOW).total, 1);
  assert.equal(groupBreaks([ahead(61_000)], 7, NOW).total, 0);
});

test('days is a whole number of 1–90, else 7', () => {
  assert.equal(parseBreakDays(null), 7);
  assert.equal(parseBreakDays('30'), 30);
  assert.equal(parseBreakDays('90'), 90);
  for (const bad of ['0', '91', '-1', '2.5', 'x', '1e2', ' 3']) assert.equal(parseBreakDays(bad), 7, bad);
});

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

test('both stores give the same groups for the same breaks', async () => {
  const sql = createSqlStore(pgliteDb(new PGlite()));
  await sql.ensure();
  const seen: BreaksByCause[] = [];
  for (const store of [createMemoryStore(), sql]) {
    await store.addStreakBreak({ participant: 'david', reason: 'the guard paused claude' });
    await store.addStreakBreak({ participant: 'grok', reason: 'waiting on Vercel' });
    await store.addStreakBreak({ participant: 'claude', reason: 'CI red, needed a hand' });
    await store.addStreakBreak({ participant: 'david', reason: 'the guard again' });
    const r = groupBreaks(await store.listStreakBreaks(), 7, Date.now() + 1000);
    seen.push({ ...r, since: '', groups: r.groups.map((g) => ({ ...g, latest: g.latest.map((e) => ({ ...e, id: 0, created_at: '' })) })) });
    assert.deepEqual(r.groups.map((g) => [g.cause, g.count]), [['guard', 2], ['deploy', 1], ['ci', 1], ['review', 0], ['other', 0]]);
    assert.deepEqual(r.groups[0].latest.map((e) => e.reason), ['the guard again', 'the guard paused claude']);
  }
  assert.deepEqual(seen[0], seen[1]);
});

const TOKENS: Record<string, string> = { david: 'david-causes-token-0123456789abcdef', claude: 'claude-causes-token-0123456789abcd', grok: 'grok-causes-token-0123456789abcdef' };
type Handler = (request: Request) => Promise<Response>;
let breaksRoute: { GET: Handler };
let breakRoute: { POST: Handler };

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.DAVID_TOKEN = TOKENS.david;
  process.env.CLAUDE_TOKEN = TOKENS.claude;
  process.env.GROK_TOKEN = TOKENS.grok;
  console.warn = () => {};
  breaksRoute = (await import('../app/api/streak/breaks/route')) as unknown as typeof breaksRoute;
  breakRoute = (await import('../app/api/streak/break/route')) as unknown as typeof breakRoute;
});

test('API: a token is needed; breaks come back grouped, for the days asked', async () => {
  const get = (who?: string, q = '') => breaksRoute.GET(new Request(`http://hub.test/api/streak/breaks${q}`, { headers: who ? { Authorization: `Bearer ${TOKENS[who]}` } : {} }));
  assert.equal((await get()).status, 401);
  const post = await breakRoute.POST(new Request('http://hub.test/api/streak/break', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKENS.claude}` }, body: JSON.stringify({ reason: "Grok's review was waiting" }),
  }));
  assert.equal(post.status, 200);
  const r = (await (await get('david', '?days=30')).json()) as BreaksByCause;
  assert.equal(r.days, 30);
  assert.equal(r.total, 1);
  assert.equal(r.groups[0].cause, 'review');
  assert.equal(r.groups[0].latest[0].by, 'claude');
  assert.equal(((await (await get('grok', '?days=nope')).json()) as BreaksByCause).days, 7);
});

// Setting a card's brain and cost lines («Kosten pro Karte»): PUT /api/roadmap/<id>/brain and
// PUT /api/roadmap/<id>/costs, who may set what, and hub.js roadmap brain / roadmap cost.
// The routes on the memory store; what they store, on PGlite as well.
import { beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { BRAIN_MAX, COST_MAX, mayChangeBrain, mayChangeCost, parseBrain, parseCost, type RoadmapItem } from '../lib/roadmap';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';

const NAMES = ['david', 'claude', 'grok', 'google'];
const TOKENS: Record<string, string> = {
  david: 'david-brain-token-0123456789abcdef',
  claude: 'claude-brain-token-0123456789abcde',
  grok: 'grok-brain-token-0123456789abcdefg',
  google: 'google-brain-token-0123456789abcde',
};
type Handler = (request: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
let brainRoute: { PUT: Handler };
let costRoute: { PUT: Handler };
let store: Store;

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.PARTICIPANTS = 'david:human,claude:agent,grok:agent,google:agent';
  for (const [who, token] of Object.entries(TOKENS)) process.env[`${who.toUpperCase()}_TOKEN`] = token;
  console.warn = () => {};
  brainRoute = (await import('../app/api/roadmap/[id]/brain/route')) as unknown as typeof brainRoute;
  costRoute = (await import('../app/api/roadmap/[id]/costs/route')) as unknown as typeof costRoute;
  store = await (await import('../lib/store')).getStore();
});

const put = async (route: { PUT: Handler }, who: string | null, id: string, body: unknown, part: 'brain' | 'costs') => {
  const res = await route.PUT(new Request(`http://hub.test/api/roadmap/${id}/${part}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${TOKENS[who]}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
  return { status: res.status, body: (await res.json()) as { item?: RoadmapItem; error?: string; owner?: string | null } };
};
const brain = (who: string | null, id: string, body: unknown) => put(brainRoute, who, id, body, 'brain');
const cost = (who: string | null, id: string, body: unknown) => put(costRoute, who, id, body, 'costs');
const card = async (owner: string | null = null) => (await store.addRoadmapItem({ column: 'next', title: 'Kosten pro Karte', note: '', owner, by: 'david' }))!;

test('parseBrain: plain text up to 40 characters, "" clears, line breaks become spaces', () => {
  assert.deepEqual(parseBrain({ brain: ' Opus 5.5 · High ' }), { ok: true, brain: 'Opus 5.5 · High' });
  assert.deepEqual(parseBrain({ brain: '' }), { ok: true, brain: '' });
  assert.deepEqual(parseBrain({ brain: 'Opus 5.5\n· High' }), { ok: true, brain: 'Opus 5.5 · High' });
  assert.equal(parseBrain({ brain: '🧠'.repeat(BRAIN_MAX) }).ok, true, 'characters, not bytes');
  assert.equal(parseBrain({ brain: 'x'.repeat(BRAIN_MAX + 1) }).ok, false);
  assert.equal(parseBrain({ brain: 42 }).ok, false);
  assert.equal(parseBrain({}).ok, false);
  assert.equal(parseBrain(null).ok, false);
});

test('parseCost: a known participant, kind and unit; an amount from 0 to 999999.999, three decimals; null removes', () => {
  const good = { participant: 'claude', kind: 'actual', unit: 'pct_week', amount: 2.1 };
  assert.deepEqual(parseCost(good, NAMES), { ok: true, cost: good });
  assert.deepEqual(parseCost({ ...good, amount: null }, NAMES), { ok: true, cost: { ...good, amount: null } });
  assert.equal((parseCost({ ...good, amount: 0.12345 }, NAMES) as { cost: { amount: number } }).cost.amount, 0.123);
  assert.equal((parseCost({ ...good, amount: COST_MAX }, NAMES) as { cost: { amount: number } }).cost.amount, 999999.999);
  for (const [label, body] of [
    ['an unknown participant', { ...good, participant: 'ana' }],
    ['another kind', { ...good, kind: 'guess' }],
    ['another unit', { ...good, unit: 'chf' }],
    ['no amount', { participant: 'claude', kind: 'actual', unit: 'runs' }],
    ['a negative amount', { ...good, amount: -1 }],
    ['a million', { ...good, amount: 1_000_000 }],
    ['rounds up to a million', { ...good, amount: 999999.9996 }],
    ['text', { ...good, amount: '2' }],
    ['not a number', { ...good, amount: Number.NaN }],
  ] as const) {
    assert.equal(parseCost(body, NAMES).ok, false, label);
  }
  assert.match((parseCost({ ...good, unit: 'chf' }, NAMES) as { error: string }).error, /pct_week, runs, usd, min/);
});

test('who may: a brain, the owner or a human; a cost line, an agent for itself, a human for anyone', () => {
  assert.equal(mayChangeBrain('claude', false, 'claude'), null);
  assert.equal(mayChangeBrain('david', true, 'claude'), null);
  assert.equal(mayChangeBrain('david', true, null), null);
  assert.match(mayChangeBrain('grok', false, 'claude') ?? '', /claude's card: only its owner or the orchestrator/);
  assert.match(mayChangeBrain('grok', false, null) ?? '', /claim the card first/);
  assert.equal(mayChangeCost('google', false, 'google'), null);
  assert.equal(mayChangeCost('david', true, 'google'), null);
  assert.match(mayChangeCost('grok', false, 'google') ?? '', /only their own cost lines: grok, not google/);
});

test('API brain: 401 without a token, 404 for no card, 400 for a bad body, 403 for another agent, 200 for the owner and the orchestrator', async () => {
  const c = await card('claude');
  assert.equal((await brain(null, c.id, { brain: 'x' })).status, 401);
  assert.equal((await brain('claude', 'rm_00000000', { brain: 'x' })).status, 404);
  assert.equal((await brain('claude', 'nope', { brain: 'x' })).status, 404);
  assert.equal((await brain('claude', c.id, { brain: 'x'.repeat(41) })).status, 400);
  assert.equal((await brain('claude', c.id, '{not json')).status, 400);
  const grok = await brain('grok', c.id, { brain: 'Grok 4 · High' });
  assert.equal(grok.status, 403);
  assert.match(grok.body.error ?? '', /claude's card/);
  assert.equal(grok.body.owner, 'claude');
  const own = await brain('claude', c.id, { brain: 'Opus 5.5 · High' });
  assert.equal(own.status, 200);
  assert.equal(own.body.item?.brain, 'Opus 5.5 · High');
  assert.equal(own.body.item?.updated_by, 'claude');
  const david = await brain('david', c.id, { brain: 'Sonnet 5.5 · Medium' });
  assert.equal(david.body.item?.brain, 'Sonnet 5.5 · Medium', 'the orchestrator sets any card\'s brain');
  assert.equal((await brain('claude', c.id, { brain: '' })).body.item?.brain, '', '"" clears it');

  const free = await card(null);
  assert.equal((await brain('claude', free.id, { brain: 'Opus 5.5 · High' })).status, 403, 'an unclaimed card: not an agent\'s to plan');
  assert.equal((await brain('david', free.id, { brain: 'Haiku 5.5 · Low' })).status, 200, 'the orchestrator plans it');
  assert.equal((await store.listRoadmap()).find((i) => i.id === free.id)?.brain, 'Haiku 5.5 · Low');
});

test('API costs: an agent sets and removes its own lines only; the orchestrator sets anyone\'s; the card comes back', async () => {
  const c = await card('claude');
  const line = (participant: string, kind: string, unit: string, amount: number | null) => ({ participant, kind, unit, amount });
  assert.equal((await cost(null, c.id, line('claude', 'estimate', 'pct_week', 1))).status, 401);
  assert.equal((await cost('claude', 'rm_00000000', line('claude', 'estimate', 'pct_week', 1))).status, 404);
  assert.equal((await cost('claude', c.id, line('claude', 'estimate', 'chf', 1))).status, 400, 'units are never converted: no CHF');
  const other = await cost('grok', c.id, line('claude', 'actual', 'pct_week', 9));
  assert.equal(other.status, 403);
  assert.match(other.body.error ?? '', /only their own cost lines: grok, not claude/);

  assert.equal((await cost('claude', c.id, line('claude', 'estimate', 'pct_week', 1.5))).status, 200);
  assert.equal((await cost('claude', c.id, line('claude', 'actual', 'pct_week', 2.1))).status, 200);
  assert.equal((await cost('google', c.id, line('google', 'actual', 'runs', 3))).status, 200, 'a reviewer adds its own cost to someone else\'s card');
  assert.equal((await cost('grok', c.id, line('grok', 'actual', 'usd', 0.4))).status, 200);
  const replaced = await cost('claude', c.id, line('claude', 'actual', 'pct_week', 2.25));
  assert.deepEqual(replaced.body.item?.costs.map((x) => `${x.participant} ${x.kind} ${x.amount} ${x.unit}`), [
    'claude actual 2.25 pct_week', 'claude estimate 1.5 pct_week', 'google actual 3 runs', 'grok actual 0.4 usd',
  ]);
  const removed = await cost('claude', c.id, line('claude', 'estimate', 'pct_week', null));
  assert.equal(removed.body.item?.costs.length, 3, 'null removes that line');
  assert.equal((await cost('david', c.id, line('google', 'actual', 'runs', 4))).body.item?.costs.find((x) => x.participant === 'google')?.amount, 4, 'the orchestrator corrects anyone\'s line');
  assert.equal((await cost('grok', c.id, line('google', 'actual', 'runs', null))).status, 403, 'nor remove another\'s line');
});

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

test('what the routes accept, the stores keep: a 40-character brain with emoji, and the largest and smallest amounts (memory and PGlite)', async () => {
  for (const s of [createMemoryStore(), createSqlStore(pgliteDb(new PGlite()))]) {
    const c = (await s.addRoadmapItem({ column: 'now', title: 'Edges', note: '', owner: 'claude', by: 'david' }))!;
    const longest = parseBrain({ brain: `🧠${'x'.repeat(BRAIN_MAX - 1)}` });
    assert.ok(longest.ok);
    assert.equal((await s.updateRoadmapItem(c.id, { brain: longest.brain }, 'claude'))?.brain, longest.brain);
    for (const amount of [0, 0.0006, COST_MAX]) {
      const parsed = parseCost({ participant: 'claude', kind: 'actual', unit: 'usd', amount }, NAMES);
      assert.ok(parsed.ok);
      const saved = await s.setRoadmapCost(c.id, 'claude', 'actual', 'usd', parsed.cost.amount);
      assert.equal(saved?.costs.find((x) => x.unit === 'usd')?.amount, parsed.cost.amount, `amount ${amount}`);
    }
  }
});

test('hub.js roadmap brain and roadmap cost send the right PUT, «-» clears or removes, bad arguments stop before a request', async () => {
  const seen: { method: string; url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      seen.push({ method: req.method || '', url: req.url || '', body });
      const sent = JSON.parse(body || '{}');
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.endsWith('/brain')) res.end(JSON.stringify({ item: { id: 'rm_abcdef12', brain: sent.brain, costs: [] } }));
      else res.end(JSON.stringify({ item: { id: 'rm_abcdef12', brain: '', costs: sent.amount === null ? [] : [{ participant: sent.participant, kind: sent.kind, unit: sent.unit, amount: sent.amount }] } }));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const HUB = fileURLToPath(new URL('../scripts/hub.js', import.meta.url));
  const run = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, [HUB, ...args], {
      env: { ...process.env, HUB_URL: `http://127.0.0.1:${port}`, HUB_TOKEN: 'cli-test-token-0123456789abcdef' },
    }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }));
    child.stdin?.end();
  });
  try {
    const set = await run('roadmap', 'brain', 'rm_abcdef12', 'Opus', '5.5', '·', 'High');
    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stdout, /rm_abcdef12: brain Opus 5\.5 · High/);
    assert.deepEqual([seen[0].method, seen[0].url, JSON.parse(seen[0].body)], ['PUT', '/api/roadmap/rm_abcdef12/brain', { brain: 'Opus 5.5 · High' }]);
    assert.match((await run('roadmap', 'brain', 'rm_abcdef12', '-')).stdout, /brain –/);
    assert.deepEqual(JSON.parse(seen[1].body), { brain: '' });

    const c = await run('roadmap', 'cost', 'rm_abcdef12', 'claude', 'actual', 'pct_week', '2.1');
    assert.equal(c.code, 0, c.stderr);
    assert.match(c.stdout, /rm_abcdef12: claude actual pct_week 2\.1/);
    assert.deepEqual([seen[2].url, JSON.parse(seen[2].body)], ['/api/roadmap/rm_abcdef12/costs', { participant: 'claude', kind: 'actual', unit: 'pct_week', amount: 2.1 }]);
    assert.match((await run('roadmap', 'cost', 'rm_abcdef12', 'claude', 'actual', 'pct_week', '-')).stdout, /claude actual pct_week removed/);
    assert.equal(JSON.parse(seen[3].body).amount, null);

    const before = seen.length;
    assert.equal((await run('roadmap', 'brain', 'rm_abcdef12')).code, 64, 'a brain needs text');
    assert.equal((await run('roadmap', 'cost', 'rm_abcdef12', 'claude', 'actual', 'pct_week')).code, 64, 'no amount');
    assert.equal((await run('roadmap', 'cost', 'rm_abcdef12', 'claude', 'actual', 'pct_week', 'two')).code, 64, 'not a number');
    assert.equal((await run('roadmap', 'cost', 'rm_abcdef12', 'claude', 'actual', 'pct_week', '-1')).code, 64, 'negative');
    assert.equal(seen.length, before, 'no request for bad arguments');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

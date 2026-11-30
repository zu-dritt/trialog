// Closing a decision card (hub #2178): parsing, who may close, the store on PGlite and in memory,
// the API route and the open/closed lists.
import { beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { parseDecisionClose } from '../lib/core';
import { decisionCloseText, type Participant } from '../lib/shared';
import { canCloseDecision, closedLine, decisionIsOpen, waitingOnMe } from '../lib/open-decisions';
import { DecisionError, SCHEMA_SQL, createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';

const PARTICIPANTS = 'ana:human:Orchestrator,scout:agent,quill:agent';
const TOKENS: Record<string, string> = {
  ana: 'ana-close-token-0123456789abcdefgh',
  scout: 'scout-close-token-0123456789abcdef',
  quill: 'quill-close-token-0123456789abcdef',
};
const PEOPLE: Participant[] = [
  { name: 'ana', kind: 'human', color: 0, label: 'Orchestrator' },
  { name: 'scout', kind: 'agent', color: 1 },
  { name: 'quill', kind: 'agent', color: 2 },
];
const NAMES = PEOPLE.map((p) => p.name);

type Handler = (request: Request, ctx?: { params: Promise<{ id: string }> }) => Promise<Response>;
let listRoute: { POST: Handler; GET: Handler };
let positionRoute: { PUT: Handler };
let closeRoute: { POST: Handler };

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  for (const name of ['GROK_TOKEN', 'CLAUDE_TOKEN', 'DAVID_TOKEN']) delete process.env[name];
  process.env.PARTICIPANTS = PARTICIPANTS;
  for (const [name, token] of Object.entries(TOKENS)) process.env[`${name.toUpperCase()}_TOKEN`] = token;
  console.warn = () => {};
  listRoute = (await import('../app/api/decisions/route')) as unknown as typeof listRoute;
  positionRoute = (await import('../app/api/decisions/[id]/route')) as unknown as typeof positionRoute;
  closeRoute = (await import('../app/api/decisions/[id]/close/route')) as unknown as typeof closeRoute;
});

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}
const must = <T>(v: T | null | undefined): T => { assert.ok(v); return v; };

test('parseDecisionClose takes done or dropped and an optional one-line note of at most 200 characters', () => {
  assert.deepEqual(parseDecisionClose({ outcome: 'done' }), { ok: true, outcome: 'done', note: null });
  assert.deepEqual(parseDecisionClose({ outcome: 'dropped', note: '  not needed\nany more ' }), { ok: true, outcome: 'dropped', note: 'not needed any more' });
  assert.deepEqual(parseDecisionClose({ outcome: 'done', note: '   ' }), { ok: true, outcome: 'done', note: null });
  assert.equal(parseDecisionClose({ outcome: 'done', note: 'x'.repeat(200) }).ok, true);
  assert.equal(parseDecisionClose({ outcome: 'done', note: 'x'.repeat(201) }).ok, false);
  assert.equal(parseDecisionClose({ outcome: 'done', note: 7 }).ok, false);
  assert.equal(parseDecisionClose({ outcome: 'closed' }).ok, false);
  assert.equal(parseDecisionClose({}).ok, false);
  assert.equal(parseDecisionClose(null).ok, false);
  assert.equal(parseDecisionClose([]).ok, false);
});

test('the reply and the muted line say how, by whom and why', () => {
  assert.equal(decisionCloseText('done', 'scout', 'shipped in PR 12'), 'Closed as done by scout: shipped in PR 12');
  assert.equal(decisionCloseText('dropped', 'ana', null), 'Closed as dropped by ana.');
  assert.equal(closedLine({ close_outcome: 'done', closed_by: 'ana', close_note: null }, PEOPLE), 'Closed · done by Orchestrator');
  assert.equal(closedLine({ close_outcome: 'dropped', closed_by: 'scout', close_note: 'not needed' }, PEOPLE), 'Closed · dropped by Scout: not needed');
});

test('the creator, the addressee and a human may close; another agent may not', () => {
  const card = { creator: 'scout' };
  assert.equal(canCloseDecision('scout', card, 'quill', PEOPLE), true, 'creator');
  assert.equal(canCloseDecision('quill', card, 'quill', PEOPLE), true, 'addressee');
  assert.equal(canCloseDecision('ana', card, 'quill', PEOPLE), true, 'a human');
  assert.equal(canCloseDecision('quill', card, 'ana', PEOPLE), false, 'another agent');
  assert.equal(canCloseDecision('quill', card, null, PEOPLE), false, 'a card to everyone: not every participant');
});

test('a closed card waits on nobody and is not open', () => {
  const decision = {
    id: 'decision_abcdefgh', message_id: 1, creator: 'scout', prompt: 'Go?', created_at: 't', agreed_at: null, positions: [],
    closed_at: null, closed_by: null, close_outcome: null, close_note: null,
  };
  assert.equal(waitingOnMe({ decision, recipient: 'ana' }, 'ana'), true);
  assert.equal(decisionIsOpen(decision), true);
  const closed = { ...decision, closed_at: 't2', closed_by: 'ana', close_outcome: 'dropped' as const };
  assert.equal(waitingOnMe({ decision: closed, recipient: 'ana' }, 'ana'), false);
  assert.equal(decisionIsOpen(closed), false);
});

const stores: [string, () => Promise<Store>][] = [
  ['memory', async () => createMemoryStore()],
  ['sql', async () => createSqlStore(pgliteDb(new PGlite()))],
];

for (const [name, make] of stores) {
  test(`${name}: closing sets who, how and why, posts one reply in the thread, and the open list leaves it out`, async () => {
    const store = await make();
    const created = must(await store.createDecision({ creator: 'scout', prompt: 'Ship the chip?', recipient: 'ana' }, NAMES));
    const other = must(await store.createDecision({ creator: 'quill', prompt: 'Rename the room?' }, NAMES));
    assert.equal(created.decision.closed_at, null);
    assert.equal(created.decision.close_outcome, null);

    const result = await store.closeDecision(created.decision.id, 'scout', 'done', 'shipped in PR 12', PEOPLE);
    assert.equal(result.status, 'ok');
    if (result.status !== 'ok') return;
    assert.ok(result.decision.closed_at);
    assert.equal(result.decision.closed_by, 'scout');
    assert.equal(result.decision.close_outcome, 'done');
    assert.equal(result.decision.close_note, 'shipped in PR 12');
    assert.equal(result.message.id, created.message.id);
    assert.equal(result.message.decision?.close_outcome, 'done', 'the message carries the closed card');
    assert.equal(result.reply.text, 'Closed as done by scout: shipped in PR 12');
    assert.equal(result.reply.sender, 'scout');
    assert.equal(result.reply.reply_to, created.message.id);
    assert.equal(result.reply.room, created.message.room);

    const ids = (cards: { id: string }[]) => cards.map((c) => c.id);
    assert.deepEqual(ids(await store.listDecisions(null, 'open')), [other.decision.id]);
    assert.deepEqual(ids(await store.listDecisions(null, 'closed')), [created.decision.id]);
    assert.deepEqual(ids(await store.listDecisions(null)).sort(), [created.decision.id, other.decision.id].sort());
    const [listed] = await store.listDecisions(null, 'closed');
    assert.equal(listed.closed_by, 'scout');
    assert.equal(listed.close_note, 'shipped in PR 12');
  });

  test(`${name}: closing twice is refused, another agent may not close, and a closed card takes no stance`, async () => {
    const store = await make();
    const toAna = must(await store.createDecision({ creator: 'scout', prompt: 'Go?', recipient: 'ana' }, NAMES));
    const before = await store.list({ limit: 100 });
    await assert.rejects(
      () => store.closeDecision(toAna.decision.id, 'quill', 'done', null, PEOPLE),
      (e: unknown) => e instanceof DecisionError && e.reason === 'close forbidden',
    );
    assert.equal((await store.list({ limit: 100 })).length, before.length, 'a refused close posts nothing');

    const closed = await store.closeDecision(toAna.decision.id, 'ana', 'dropped', null, PEOPLE);
    assert.equal(closed.status, 'ok');
    if (closed.status === 'ok') assert.equal(closed.reply.text, 'Closed as dropped by ana.');
    await assert.rejects(
      () => store.closeDecision(toAna.decision.id, 'scout', 'done', null, PEOPLE),
      (e: unknown) => e instanceof DecisionError && e.reason === 'closed',
    );
    await assert.rejects(
      () => store.recordDecisionPosition(toAna.decision.id, 'ana', 'agree', null, NAMES, undefined, PEOPLE),
      (e: unknown) => e instanceof DecisionError && e.reason === 'closed',
    );
    await assert.rejects(
      () => store.closeDecision('decision_doesnotexist', 'ana', 'done', null, PEOPLE),
      (e: unknown) => e instanceof DecisionError && e.reason === 'not found',
    );

    // The addressee of an agent-addressed card may close it too.
    const toQuill = must(await store.createDecision({ creator: 'scout', prompt: 'Review it?', recipient: 'quill' }, NAMES));
    assert.equal((await store.closeDecision(toQuill.decision.id, 'quill', 'done', null, PEOPLE)).status, 'ok');
  });

  test(`${name}: closing a card changes the decisions fingerprint, so the live stream sends it`, async () => {
    const store = await make();
    const created = must(await store.createDecision({ creator: 'scout', prompt: 'Go?' }, NAMES));
    const before = (await store.version()).decisions;
    await store.closeDecision(created.decision.id, 'scout', 'done', null, PEOPLE);
    assert.notEqual((await store.version()).decisions, before);
  });

  test(`${name}: closing is rate-limited like a post`, async () => {
    const store = await make();
    const created = must(await store.createDecision({ creator: 'scout', prompt: 'Go?' }, NAMES));
    assert.deepEqual(await store.closeDecision(created.decision.id, 'scout', 'done', null, PEOPLE, 1), { status: 'rate_limited' });
    assert.equal((await store.listDecisions(null, 'open')).length, 1, 'still open');
  });
}

test('sql: the columns refuse a note over 200 characters, an unknown outcome and a badly shaped name', async () => {
  const pg = new PGlite();
  const store = createSqlStore(pgliteDb(pg));
  const created = must(await store.createDecision({ creator: 'scout', prompt: 'Go?' }, NAMES));
  const id = created.decision.id;
  await pg.query(`UPDATE decision_cards SET closed_at = now(), closed_by = 'ana', close_outcome = 'done', close_note = $2 WHERE id = $1`, [id, 'x'.repeat(200)]);
  await assert.rejects(pg.query(`UPDATE decision_cards SET close_note = $2 WHERE id = $1`, [id, 'x'.repeat(201)]));
  await assert.rejects(pg.query(`UPDATE decision_cards SET close_outcome = 'maybe' WHERE id = $1`, [id]));
  await assert.rejects(pg.query(`UPDATE decision_cards SET closed_by = 'Not A Name' WHERE id = $1`, [id]));
});

test('migration 023 applies by hand to a database that has cards, and leaves them open', async () => {
  const pg = new PGlite();
  // The schema as it was before 023: everything up to the decision_cards close columns.
  const cut = SCHEMA_SQL.indexOf('ALTER TABLE decision_cards ADD COLUMN IF NOT EXISTS closed_at');
  assert.ok(cut > 0);
  await pg.exec(SCHEMA_SQL.slice(0, cut));
  await pg.query(`INSERT INTO messages (sender, text) VALUES ('scout', 'Go?')`);
  await pg.query(`INSERT INTO decision_cards (id, message_id, creator, prompt) VALUES ('decision_oldcard01', 1, 'scout', 'Go?')`);
  const migration = await readFile(new URL('../migrations/023-decision-close.sql', import.meta.url), 'utf8');
  await pg.exec(migration);
  await pg.exec(migration); // idempotent
  const store = createSqlStore(pgliteDb(pg));
  const [old] = await store.listDecisions(null, 'open');
  assert.equal(old.id, 'decision_oldcard01');
  assert.equal(old.closed_at, null);
  assert.equal(old.close_outcome, null);
});

test('API: POST /api/decisions/<id>/close, 403 for others, 409 twice, and GET ?status=open|closed', async () => {
  const req = (path: string, who: string | null, init: RequestInit = {}) => new Request(`http://hub.test${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${TOKENS[who]}` } : {}) },
  });
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const close = (id: string, who: string | null, body: unknown) =>
    closeRoute.POST(req(`/api/decisions/${id}/close`, who, { method: 'POST', body: JSON.stringify(body) }), params(id));

  const created = await listRoute.POST(req('/api/decisions', 'scout', { method: 'POST', body: JSON.stringify({ prompt: 'Ship the chip?', to: 'ana' }) }));
  assert.equal(created.status, 201);
  const { decision } = await created.json() as { decision: { id: string } };
  const other = await (await listRoute.POST(req('/api/decisions', 'quill', { method: 'POST', body: JSON.stringify({ prompt: 'Keep it?' }) }))).json() as { decision: { id: string } };

  assert.equal((await close(decision.id, null, { outcome: 'done' })).status, 401);
  assert.equal((await close('not-a-card', 'ana', { outcome: 'done' })).status, 400);
  assert.equal((await close(decision.id, 'ana', { outcome: 'maybe' })).status, 400);
  assert.equal((await close('decision_doesnotexist', 'ana', { outcome: 'done' })).status, 404);
  const forbidden = await close(decision.id, 'quill', { outcome: 'done' });
  assert.equal(forbidden.status, 403);
  assert.match(((await forbidden.json()) as { error: string }).error, /raised this card/);

  const ok = await close(decision.id, 'ana', { outcome: 'done', note: 'shipped', closed_by: 'scout' });
  assert.equal(ok.status, 200);
  const body = await ok.json() as { decision: { closed_at: string | null; closed_by: string; close_outcome: string; close_note: string }; reply: { text: string } };
  assert.ok(body.decision.closed_at);
  assert.equal(body.decision.closed_by, 'ana', 'who closed comes from the token');
  assert.equal(body.decision.close_outcome, 'done');
  assert.equal(body.decision.close_note, 'shipped');
  assert.equal(body.reply.text, 'Closed as done by ana: shipped');

  assert.equal((await close(decision.id, 'scout', { outcome: 'dropped' })).status, 409);
  const stance = await positionRoute.PUT(req(`/api/decisions/${decision.id}`, 'ana', { method: 'PUT', body: JSON.stringify({ stance: 'agree' }) }), params(decision.id));
  assert.equal(stance.status, 409, 'a closed card takes no Agree');

  type Listing = { decisions: { decision: { id: string; close_outcome: string | null } }[] };
  const list = async (query: string) => ((await (await listRoute.GET(req(`/api/decisions${query}`, 'ana'))).json()) as Listing).decisions.map((d) => d.decision.id);
  assert.deepEqual(await list('?status=open'), [other.decision.id]);
  assert.deepEqual(await list('?status=closed'), [decision.id]);
  assert.deepEqual((await list('')).sort(), [decision.id, other.decision.id].sort());
  assert.deepEqual(await list('?status=open&room=all'), [other.decision.id]);
  assert.equal((await listRoute.GET(req('/api/decisions?status=whatever', 'ana'))).status, 400);
  const all = (await (await listRoute.GET(req('/api/decisions?status=closed', 'ana'))).json()) as Listing;
  assert.equal(all.decisions[0].decision.close_outcome, 'done', 'card JSON carries the close fields');
});

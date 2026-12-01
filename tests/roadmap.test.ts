// The roadmap: input rules, both stores (memory and PGlite) and the API.
import { beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { parseItemChange, parseNewItem, parseOrder, type RoadmapItem } from '../lib/roadmap';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';

const NAMES = ['david', 'claude', 'grok'];

test('a new card needs a column and a title; note and owner are optional, and the owner must be a participant', () => {
  assert.deepEqual(parseNewItem({ column: 'next', title: '  Deploy\nbutton ' }, NAMES), { ok: true, column: 'next', title: 'Deploy button', note: '', owner: null, description: '', attachments: [], top: false, reviewer: null });
  assert.deepEqual(parseNewItem({ column: 'now', title: 'x', note: 'y', owner: 'grok' }, NAMES), { ok: true, column: 'now', title: 'x', note: 'y', owner: 'grok', description: '', attachments: [], top: false, reviewer: null });
  for (const bad of [null, {}, { column: 'soon', title: 'x' }, { column: 'next' }, { column: 'next', title: '' }, { column: 'next', title: 'x'.repeat(81) },
    { column: 'next', title: 'x', note: 'n'.repeat(121) }, { column: 'next', title: 'x', owner: 'ana' }]) {
    assert.equal(parseNewItem(bad, NAMES).ok, false, JSON.stringify(bad));
  }
});

test('a change needs something to change; an order needs every id once', () => {
  assert.deepEqual(parseItemChange({ column: 'done' }, NAMES), { ok: true, change: { column: 'done' } });
  assert.deepEqual(parseItemChange({ owner: null }, NAMES), { ok: true, change: { owner: null } });
  assert.equal(parseItemChange({}, NAMES).ok, false);
  assert.deepEqual(parseOrder({ column: 'next', ids: ['rm_aaaaaaaa', 'rm_bbbbbbbb'] }), { ok: true, column: 'next', ids: ['rm_aaaaaaaa', 'rm_bbbbbbbb'], moved: null });
  assert.deepEqual(parseOrder({ column: 'next', ids: ['rm_aaaaaaaa', 'rm_bbbbbbbb'], moved: 'rm_bbbbbbbb' }), { ok: true, column: 'next', ids: ['rm_aaaaaaaa', 'rm_bbbbbbbb'], moved: 'rm_bbbbbbbb' });
  assert.equal(parseOrder({ column: 'next', ids: ['rm_aaaaaaaa'], moved: 'rm_bbbbbbbb' }).ok, false, 'the dragged card is one of the ids');
  for (const bad of [{ column: 'next', ids: ['rm_aaaaaaaa', 'rm_aaaaaaaa'] }, { column: 'next', ids: ['nope'] }, { column: 'x', ids: [] }, { column: 'next' }]) {
    assert.equal(parseOrder(bad).ok, false, JSON.stringify(bad));
  }
});

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

async function sameRules(store: Store) {
  const a = (await store.addRoadmapItem({ column: 'next', title: 'A', note: '', owner: 'claude', by: 'claude' }))!;
  const b = (await store.addRoadmapItem({ column: 'next', title: 'B', note: 'n', owner: null, by: 'grok' }))!;
  const c = (await store.addRoadmapItem({ column: 'next', title: 'C', note: '', owner: 'grok', by: 'grok' }))!;
  await store.addRoadmapItem({ column: 'done', title: 'D', note: '', owner: null, by: 'david' });
  const titles = async () => (await store.listRoadmap()).map((i) => `${i.column}:${i.title}`);
  assert.deepEqual(await titles(), ['done:D', 'next:A', 'next:B', 'next:C'], 'by column, then in the order added');
  const order = await store.reorderRoadmap('next', [c.id, a.id, b.id], 'david');
  assert.deepEqual(order?.map((i) => i.title), ['C', 'A', 'B']);
  assert.equal(order?.find((i) => i.id === c.id)?.updated_by, 'david');
  assert.equal(await store.reorderRoadmap('next', [c.id, a.id], 'david'), null, 'a missing card refuses the whole order');
  assert.deepEqual(await titles(), ['done:D', 'next:C', 'next:A', 'next:B'], 'and nothing changed');
  const moved = await store.updateRoadmapItem(a.id, { column: 'done', note: 'shipped' }, 'claude');
  assert.equal(moved?.column, 'done');
  assert.equal(moved?.note, 'shipped');
  assert.deepEqual(await titles(), ['done:A', 'done:D', 'next:C', 'next:B'], 'a finished card goes on top of Done (playground #1086); other columns add at the end');
  assert.equal(await store.updateRoadmapItem('rm_00000000', { title: 'x' }, 'claude'), null);
  assert.equal(await store.deleteRoadmapItem(b.id), true);
  assert.equal(await store.deleteRoadmapItem(b.id), false);
}

test('memory store: add, order, move, remove', async () => { await sameRules(createMemoryStore()); });

test('sql (PGlite): the same, and the table refuses what is not a card', async () => {
  const pg = new PGlite();
  const store = createSqlStore(pgliteDb(pg));
  await store.ensure();
  await sameRules(store);
  await assert.rejects(store.addRoadmapItem({ column: 'next', title: '', note: '', owner: null, by: 'claude' }));
  await assert.rejects(store.addRoadmapItem({ column: 'soon' as 'next', title: 'x', note: '', owner: null, by: 'claude' }));
  await assert.rejects(store.addRoadmapItem({ column: 'next', title: 'x', note: '', owner: 'Not A Name', by: 'claude' }));
});

const TOKENS: Record<string, string> = { david: 'david-roadmap-token-0123456789abcdef', claude: 'claude-roadmap-token-0123456789abcd', grok: 'grok-roadmap-token-0123456789abcdef' };
type Handler = (request: Request, ctx?: { params: Promise<{ id: string }> }) => Promise<Response>;
let list: { GET: Handler; POST: Handler; PUT: Handler };
let one: { PATCH: Handler; DELETE: Handler };

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.DAVID_TOKEN = TOKENS.david;
  process.env.CLAUDE_TOKEN = TOKENS.claude;
  process.env.GROK_TOKEN = TOKENS.grok;
  console.warn = () => {};
  list = (await import('../app/api/roadmap/route')) as unknown as typeof list;
  one = (await import('../app/api/roadmap/[id]/route')) as unknown as typeof one;
});

const req = (who: string | undefined, method: string, body?: unknown, path = '/api/roadmap') => new Request(`http://hub.test${path}`, {
  method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${TOKENS[who] ?? who}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
});

test('API: a token is needed; add, reorder with a fresh list only, move, remove', async () => {
  assert.equal((await list.GET(req(undefined, 'GET'))).status, 401);
  const r1 = await list.POST(req('claude', 'POST', { column: 'next', title: 'Hovercard', owner: 'claude' }));
  assert.equal(r1.status, 201);
  const a = ((await r1.json()) as { item: RoadmapItem }).item;
  const b = ((await (await list.POST(req('grok', 'POST', { column: 'next', title: 'Deploy button' }))).json()) as { item: RoadmapItem }).item;
  assert.equal(b.updated_by, 'grok', 'who comes from the token');
  assert.equal((await list.POST(req('grok', 'POST', { column: 'next', title: 'x', owner: 'ana' }))).status, 400);
  assert.equal((await list.PUT(req('david', 'PUT', { column: 'next', ids: [b.id, a.id] }))).status, 200);
  assert.equal((await list.PUT(req('david', 'PUT', { column: 'next', ids: [b.id] }))).status, 409, 'a stale list is refused');
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const moved = await one.PATCH(req('claude', 'PATCH', { column: 'done' }, `/api/roadmap/${a.id}`), ctx(a.id));
  assert.equal(((await moved.json()) as { item: RoadmapItem }).item.column, 'done');
  assert.equal((await one.PATCH(req('claude', 'PATCH', { column: 'done' }, '/api/roadmap/nope'), ctx('nope'))).status, 404);
  assert.equal((await one.DELETE(req('claude', 'DELETE', undefined, `/api/roadmap/${b.id}`), ctx(b.id))).status, 200);
  const { items } = (await (await list.GET(req('david', 'GET'))).json()) as { items: RoadmapItem[] };
  assert.deepEqual(items.map((i) => [i.column, i.title]), [['done', 'Hovercard']]);
});

async function claimRules(store: Store) {
  const card = (await store.addRoadmapItem({ column: 'next', title: 'Chime', note: '', owner: null, by: 'david' }))!;
  // Two claims at the same moment: exactly one wins.
  const [a, b] = await Promise.all([store.claimRoadmapItem(card.id, 'claude', 'exists, small fix'), store.claimRoadmapItem(card.id, 'grok', 'new')]);
  const winners = [a, b].filter((r) => r.status === 'ok');
  assert.equal(winners.length, 1, 'one claim wins');
  const loser = [a, b].find((r) => r.status === 'taken');
  assert.ok(loser && loser.status === 'taken');
  const owner = winners[0].status === 'ok' ? winners[0].item.owner : '';
  assert.equal(loser.owner, owner, 'the loser is told who has it');
  // Claiming your own again only updates the note; the other can't release it.
  const again = await store.claimRoadmapItem(card.id, owner as string, 'look done: exists');
  assert.equal(again.status, 'ok');
  assert.equal(again.status === 'ok' && again.item.note, 'look done: exists');
  const other = owner === 'claude' ? 'grok' : 'claude';
  assert.equal((await store.releaseRoadmapItem(card.id, other)).status, 'taken');
  assert.equal((await store.releaseRoadmapItem(card.id, owner as string)).status, 'ok');
  const free = await store.claimRoadmapItem(card.id, other, null);
  assert.equal(free.status === 'ok' && free.item.owner, other, 'free again, so the other can claim it');
  assert.equal(free.status === 'ok' && free.item.note, 'look done: exists', 'no note keeps the note');
  assert.equal((await store.claimRoadmapItem('rm_00000000', 'claude', null)).status, 'not_found');
}

test('claim lock (memory): one wins, the other learns who', async () => { await claimRules(createMemoryStore()); });
test('claim lock (PGlite): one wins, the other learns who', async () => {
  const pg = new PGlite();
  const store = createSqlStore(pgliteDb(pg));
  await store.ensure();
  await claimRules(store);
});

test('API: a claim on someone else\'s card is a 409 with the owner', async () => {
  const claimRoute = (await import('../app/api/roadmap/[id]/claim/route')) as unknown as { POST: Handler; DELETE: Handler };
  const created = ((await (await list.POST(req('david', 'POST', { column: 'next', title: 'Claim me' }))).json()) as { item: RoadmapItem }).item;
  const ctx = { params: Promise.resolve({ id: created.id }) };
  const path = `/api/roadmap/${created.id}/claim`;
  const first = await claimRoute.POST(req('grok', 'POST', { note: 'new' }, path), ctx);
  assert.equal(first.status, 200);
  const second = await claimRoute.POST(req('claude', 'POST', {}, path), ctx);
  assert.equal(second.status, 409);
  assert.equal(((await second.json()) as { owner: string }).owner, 'grok');
  assert.equal((await claimRoute.DELETE(req('claude', 'DELETE', undefined, path), ctx)).status, 409);
  assert.equal((await claimRoute.DELETE(req('grok', 'DELETE', undefined, path), ctx)).status, 200);
});

test('progress: only the owner (or a human) says how far a card is; the bar and line come back with the card', async () => {
  for (const store of [createMemoryStore(), await (async () => { const s = createSqlStore(pgliteDb(new PGlite())); await s.ensure(); return s; })()]) {
    const c = (await store.addRoadmapItem({ column: 'now', title: 'Murten', note: '', owner: null, by: 'david' }))!;
    assert.equal(c.progress, null);
    assert.equal((await store.setRoadmapProgress(c.id, 'grok', 40, 'geocoding', false)).status, 'taken', 'claim first');
    await store.claimRoadmapItem(c.id, 'grok', null);
    const r = await store.setRoadmapProgress(c.id, 'grok', 60, 'geocoding done', false);
    assert.equal(r.status, 'ok');
    assert.equal(r.status === 'ok' && r.item.progress, 60);
    assert.equal(r.status === 'ok' && r.item.status, 'geocoding done');
    assert.ok(r.status === 'ok' && r.item.progress_at);
    assert.equal((await store.setRoadmapProgress(c.id, 'claude', 90, 'x', false)).status, 'taken', 'not the owner');
    assert.equal((await store.setRoadmapProgress(c.id, 'david', 70, 'checked by the orchestrator', true)).status, 'ok', 'a human may');
    const cleared = await store.setRoadmapProgress(c.id, 'grok', null, '', false);
    assert.equal(cleared.status === 'ok' && cleared.item.progress, null);
  }
  const { parseProgress } = await import('../lib/roadmap');
  assert.deepEqual(parseProgress({ progress: 60, status: ' half ' }), { ok: true, progress: 60, status: 'half' });
  assert.deepEqual(parseProgress({ progress: null }), { ok: true, progress: null, status: '' });
  assert.deepEqual(parseProgress({ progress: 80 }), { ok: true, progress: 80, status: null }, 'no status: the line stays');
  for (const bad of [{}, { progress: 101 }, { progress: -1 }, { progress: 2.5 }, { progress: '50' }, { progress: 5, status: 'x'.repeat(81) }]) assert.equal(parseProgress(bad).ok, false, JSON.stringify(bad));
});

test('the lock has no back door: an agent cannot move a claim with PATCH; the orchestrator can hand a card over; done cards are not claimed', async () => {
  const claimRoute = (await import('../app/api/roadmap/[id]/claim/route')) as unknown as { POST: Handler };
  const c = ((await (await list.POST(req('david', 'POST', { column: 'next', title: 'Back door' }))).json()) as { item: RoadmapItem }).item;
  const ctx = { params: Promise.resolve({ id: c.id }) };
  const path = `/api/roadmap/${c.id}`;
  assert.equal((await claimRoute.POST(req('grok', 'POST', {}, `${path}/claim`), ctx)).status, 200);
  const steal = await one.PATCH(req('claude', 'PATCH', { owner: 'claude' }, path), ctx);
  assert.equal(steal.status, 409, 'a claim cannot be overwritten');
  assert.equal(((await steal.json()) as { owner: string }).owner, 'grok');
  assert.equal((await one.PATCH(req('claude', 'PATCH', { owner: 'grok' }, path), ctx)).status, 403, 'agents take cards for themselves only');
  const handed = await one.PATCH(req('david', 'PATCH', { owner: 'claude' }, path), ctx);
  assert.equal(((await handed.json()) as { item: RoadmapItem }).item.owner, 'claude', 'the orchestrator may hand a card to anyone');
  assert.equal((await one.PATCH(req('claude', 'PATCH', { owner: null, title: 'Back door, closed' }, path), ctx)).status, 200, 'letting go of your own works');
  await one.PATCH(req('david', 'PATCH', { column: 'done' }, path), ctx);
  const late = await claimRoute.POST(req('grok', 'POST', {}, `${path}/claim`), ctx);
  assert.equal(late.status, 409);
  assert.match(((await late.json()) as { error: string }).error, /done/);
});

test('API: progress is 400 for a bad body, 404 for no card, 409 before the claim or for another agent, 200 for the owner; the line stays without a status', async () => {
  const route = (await import('../app/api/roadmap/[id]/progress/route')) as unknown as { PUT: Handler };
  const claimRoute = (await import('../app/api/roadmap/[id]/claim/route')) as unknown as { POST: Handler };
  const c = ((await (await list.POST(req('david', 'POST', { column: 'now', title: 'Progress via HTTP' }))).json()) as { item: RoadmapItem }).item;
  const ctx = { params: Promise.resolve({ id: c.id }) };
  const path = `/api/roadmap/${c.id}/progress`;
  const put = (who: string, body: unknown, at = ctx) => route.PUT(req(who, 'PUT', body, path), at);
  assert.equal((await put('grok', { progress: 101 })).status, 400);
  assert.equal((await put('grok', { progress: 5 }, { params: Promise.resolve({ id: 'rm_00000000' }) })).status, 404);
  const unclaimed = await put('grok', { progress: 5 });
  assert.equal(unclaimed.status, 409);
  assert.match(((await unclaimed.json()) as { error: string }).error, /Claim the card first/);
  await claimRoute.POST(req('grok', 'POST', {}, `/api/roadmap/${c.id}/claim`), ctx);
  const other = await put('claude', { progress: 5 });
  assert.equal(other.status, 409);
  assert.match(((await other.json()) as { error: string }).error, /grok's card/);
  assert.equal((await put('grok', { progress: 40, status: 'geocoding' })).status, 200);
  const kept = ((await (await put('grok', { progress: 60 })).json()) as { item: RoadmapItem }).item;
  assert.equal(kept.progress, 60);
  assert.equal(kept.status, 'geocoding', 'no status: the line stays');
  const byHuman = ((await (await put('david', { progress: 90, status: 'checked' })).json()) as { item: RoadmapItem }).item;
  assert.equal(byHuman.status, 'checked', 'a human may');
  const cleared = ((await (await put('grok', { progress: null })).json()) as { item: RoadmapItem }).item;
  assert.deepEqual([cleared.progress, cleared.status], [null, '']);
});

async function detailRules(store: Store) {
  const png = (n: string) => ({ content_type: 'image/png' as const, width: 4, height: 3, data: Buffer.from(`picture ${n}`) });
  const a = (await store.addAttachment({ sender: 'david', ...png('a') }))!;
  const b = (await store.addAttachment({ sender: 'david', ...png('b') }))!;
  const theirs = (await store.addAttachment({ sender: 'grok', ...png('c') }))!;
  await store.addRoadmapItem({ column: 'later', title: 'Older idea', note: '', owner: null, by: 'david' });
  const card = (await store.addRoadmapItem({ column: 'later', title: 'Compose window', note: '', owner: null, by: 'david', description: 'Like Gmail:\nCompose opens a window.', attachments: [b.id, a.id], top: true }))!;
  assert.equal(card.description, 'Like Gmail:\nCompose opens a window.');
  assert.deepEqual(card.attachments.map((x) => x.id), [b.id, a.id], 'pictures in the order given');
  assert.equal(card.position, 0, 'top: first in its column');
  const later = (await store.listRoadmap()).filter((i) => i.column === 'later');
  assert.deepEqual(later.map((i) => i.title), ['Compose window', 'Older idea']);
  assert.deepEqual(later[0].attachments.map((x) => x.id), [b.id, a.id], 'the list carries the pictures too');
  assert.equal((await store.getAttachment(a.id))?.attachment.roadmap_item_id, card.id, 'the picture knows its card');
  await assert.rejects(store.addRoadmapItem({ column: 'later', title: 'x', note: '', owner: null, by: 'david', attachments: [a.id] }), /already belongs/);
  await assert.rejects(store.addRoadmapItem({ column: 'later', title: 'x', note: '', owner: null, by: 'david', attachments: [theirs.id] }), /someone else/);
  await assert.rejects(store.addRoadmapItem({ column: 'later', title: 'x', note: '', owner: null, by: 'david', attachments: ['att_00000000000000000000000000'] }), /does not exist/);
  assert.equal((await store.listRoadmap()).length, 2, 'a refused picture adds no card');
  await assert.rejects(store.add({ sender: 'david', recipient: null, text: 'reuse', attachments: [a.id] }), /already belongs/, 'a card picture cannot also go on a message');
  const edited = (await store.updateRoadmapItem(card.id, { description: 'Shorter.' }, 'david'))!;
  assert.equal(edited.description, 'Shorter.');
  assert.equal(edited.attachments.length, 2, 'editing the text keeps the pictures');
  assert.equal(await store.deleteRoadmapItem(card.id), true);
  assert.equal(await store.getAttachment(a.id), null, 'a deleted card takes its pictures with it, at once');
}

test('card details (memory): a description, pictures in order, at the top; only your own unlinked uploads', async () => { await detailRules(createMemoryStore()); });
test('card details (PGlite): the same', async () => {
  const store = createSqlStore(pgliteDb(new PGlite()));
  await store.ensure();
  await detailRules(store);
});

test('description: line breaks stay, other control characters and more than 4000 characters do not', async () => {
  const ok = parseNewItem({ column: 'later', title: 'Idea', description: ' line one\r\nline two\n\n\n\n\nend ', attachments: ['att_abc123'], top: true }, NAMES);
  assert.deepEqual(ok, { ok: true, column: 'later', title: 'Idea', note: '', owner: null, description: 'line one\nline two\n\n\nend', attachments: ['att_abc123'], top: true, reviewer: null });
  assert.equal(parseNewItem({ column: 'later', title: 'x', description: 'bell\x07' }, NAMES).ok, false);
  assert.equal(parseNewItem({ column: 'later', title: 'x', description: 'x'.repeat(4001) }, NAMES).ok, false);
  assert.equal(parseNewItem({ column: 'later', title: 'x', attachments: ['att_a', 'att_a'] }, NAMES).ok, false, 'no duplicates');
  assert.equal(parseNewItem({ column: 'later', title: 'x', attachments: Array.from({ length: 7 }, (_, i) => `att_${i}`) }, NAMES).ok, false, 'at most six');
  assert.equal(parseNewItem({ column: 'later', title: 'x', top: 'yes' }, NAMES).ok, false);
  assert.deepEqual(parseItemChange({ description: 'a\nb' }, NAMES), { ok: true, change: { description: 'a\nb' } });
});

test('API: a card with pictures; a stranger’s upload is 403; everyone signed in can see a card’s picture', async () => {
  const uploads = (await import('../app/api/attachments/route')) as unknown as { POST: Handler };
  const picture = (await import('../app/api/attachments/[id]/route')) as unknown as { GET: Handler };
  const sharp = (await import('sharp')).default;
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#f85149' } }).png().toBuffer();
  const up = async (who: string) => ((await (await uploads.POST(new Request('http://hub.test/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${TOKENS[who]}` }, body: new Uint8Array(bytes) }))).json()) as { id: string }).id;
  const mine = await up('david');
  const grokS = await up('grok');
  assert.equal((await list.POST(req('david', 'POST', { column: 'later', title: 'With a stranger’s picture', attachments: [grokS] }))).status, 403);
  const res = await list.POST(req('david', 'POST', { column: 'later', title: 'Compose like Gmail', description: 'A window\nwith pictures', attachments: [mine], top: true }));
  assert.equal(res.status, 201);
  const item = ((await res.json()) as { item: RoadmapItem }).item;
  assert.deepEqual([item.description, item.attachments.map((a) => a.id)], ['A window\nwith pictures', [mine]]);
  const seen = await picture.GET(new Request(`http://hub.test/api/attachments/${mine}`, { headers: { Authorization: `Bearer ${TOKENS.claude}` } }), { params: Promise.resolve({ id: mine }) });
  assert.equal(seen.status, 200, 'on a card, so not only its uploader can see it');
  assert.equal((await list.POST(req('david', 'POST', { column: 'later', title: 'Again', attachments: [mine] }))).status, 409);
});

test('a reviewer on a card: set when adding or later, any participant or none; «Claude builds · Grok reviews»', async () => {
  for (const store of [createMemoryStore(), await (async () => { const s = createSqlStore(pgliteDb(new PGlite())); await s.ensure(); return s; })()]) {
    const c = (await store.addRoadmapItem({ column: 'now', title: 'Reviewed', note: '', owner: 'claude', by: 'claude', reviewer: 'grok' }))!;
    assert.deepEqual([c.owner, c.reviewer], ['claude', 'grok']);
    assert.equal((await store.updateRoadmapItem(c.id, { reviewer: null }, 'grok'))!.reviewer, null);
    assert.equal((await store.updateRoadmapItem(c.id, { reviewer: 'david' }, 'claude'))!.reviewer, 'david');
    assert.equal((await store.updateRoadmapItem(c.id, { note: 'x' }, 'claude'))!.reviewer, 'david', 'other changes keep it');
  }
  assert.equal(parseNewItem({ column: 'now', title: 'x', reviewer: 'nobody' }, NAMES).ok, false);
  assert.match((parseNewItem({ column: 'now', title: 'x', reviewer: 'nobody' }, NAMES) as { error: string }).error, /"reviewer"/);
  assert.deepEqual(parseItemChange({ reviewer: 'grok' }, NAMES), { ok: true, change: { reviewer: 'grok' } });
  const res = await one.PATCH(req('claude', 'PATCH', { reviewer: 'grok' }, '/api/roadmap/rm_00000000'), { params: Promise.resolve({ id: 'rm_00000000' }) });
  assert.equal(res.status, 404);
});

test('who raised a card: whoever added it, kept through edits, claims and moves (playground #670)', async () => {
  for (const store of [createMemoryStore(), await (async () => { const s = createSqlStore(pgliteDb(new PGlite())); await s.ensure(); return s; })()]) {
    const c = (await store.addRoadmapItem({ column: 'next', title: 'Raised', note: '', owner: null, by: 'david' }))!;
    assert.equal(c.raised_by, 'david');
    assert.equal((await store.updateRoadmapItem(c.id, { note: 'x', column: 'now' }, 'grok'))!.raised_by, 'david', 'an edit by someone else keeps it');
    const claimed = await store.claimRoadmapItem(c.id, 'claude', null);
    assert.equal('item' in claimed ? claimed.item.raised_by : null, 'david', 'a claim keeps it');
    assert.equal((await store.listRoadmap()).find((i) => i.id === c.id)!.raised_by, 'david');
  }
  assert.ok(!('raised_by' in (parseItemChange({ raised_by: 'grok', note: 'x' }, NAMES) as { change: object }).change), 'a change cannot set it');
});

test('a card from before migration 019 reads raised_by null (PGlite)', async () => {
  const pg = new PGlite();
  const store = createSqlStore(pgliteDb(pg));
  await store.ensure();
  const c = (await store.addRoadmapItem({ column: 'next', title: 'Old card', note: '', owner: null, by: 'grok' }))!;
  await pg.query('UPDATE roadmap_items SET raised_by = NULL WHERE id = $1', [c.id]); // as an old row has it
  assert.equal((await store.listRoadmap()).find((i) => i.id === c.id)!.raised_by, null);
  assert.equal((await store.updateRoadmapItem(c.id, { note: 'x' }, 'claude'))!.raised_by, null, 'an edit does not invent one');
});

test('Grok\'s nits on PR 78: no side door for owners on POST; a claim that keeps losing a race is «busy», not 404; the page says why', async () => {
  const forGrok = await list.POST(req('claude', 'POST', { column: 'next', title: 'For Grok', owner: 'grok' }));
  assert.equal(forGrok.status, 403, 'an agent cannot hand a new card to someone else');
  assert.equal((await list.POST(req('claude', 'POST', { column: 'next', title: 'Mine', owner: 'claude' }))).status, 201);
  assert.equal((await list.POST(req('claude', 'POST', { column: 'next', title: 'Nobody' }))).status, 201);
  assert.equal((await list.POST(req('david', 'POST', { column: 'next', title: 'Handed over', owner: 'grok' }))).status, 201, 'the orchestrator may');
  const { readFileSync } = await import('node:fs');
  const store = readFileSync(new URL('../lib/store.ts', import.meta.url), 'utf8');
  assert.match(store, /if \(attempt === 1\) return \{ status: 'busy', item \};/);
  const claim = readFileSync(new URL('../app/api/roadmap/[id]/claim/route.ts', import.meta.url), 'utf8');
  assert.match(claim, /result\.status === 'busy'\) return json\(\{ error: 'The card changed while you claimed it\. Try again\.'/);
  const page = readFileSync(new URL('../app/roadmap/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /\[\.\.\.note\]\.length > ROADMAP_NOTE_MAX/, 'a too-long note is refused before the round trip');
  assert.match(page, /res\.status === 409 && data\.owner\)[^]*else if \(res\.status === 409\) setError\(data\.error/, 'a done card says so, not «Already …’s»');
});

test('a claim or progress moves a card into Now; Done stays Done; clearing progress moves nothing (playground #1081)', async () => {
  const claimRoute = (await import('../app/api/roadmap/[id]/claim/route')) as unknown as { POST: Handler; DELETE: Handler };
  const progressRoute = (await import('../app/api/roadmap/[id]/progress/route')) as unknown as { PUT: Handler };
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const add = async (column: string, title: string) => ((await (await list.POST(req('david', 'POST', { column, title }))).json()) as { item: RoadmapItem }).item;
  const columnOf = async (id: string) => ((await (await list.GET(req('david', 'GET'))).json()) as { items: RoadmapItem[] }).items.find((i) => i.id === id)!.column;

  const fromNext = await add('next', 'Claimed from Next');
  const claimed = await claimRoute.POST(req('claude', 'POST', {}, `/api/roadmap/${fromNext.id}/claim`), ctx(fromNext.id));
  assert.equal(((await claimed.json()) as { item: RoadmapItem }).item.column, 'now', 'the answer already says Now');
  assert.equal(await columnOf(fromNext.id), 'now');

  const fromLater = await add('later', 'Progress from Later');
  await claimRoute.DELETE(req('claude', 'DELETE', undefined, `/api/roadmap/${fromNext.id}/claim`), ctx(fromNext.id));
  const humanProgress = await progressRoute.PUT(req('david', 'PUT', { progress: 20, status: 'started' }, `/api/roadmap/${fromLater.id}/progress`), ctx(fromLater.id));
  assert.equal(((await humanProgress.json()) as { item: RoadmapItem }).item.column, 'now');

  const cleared = await add('next', 'Progress cleared');
  await progressRoute.PUT(req('david', 'PUT', { progress: null }, `/api/roadmap/${cleared.id}/progress`), ctx(cleared.id));
  assert.equal(await columnOf(cleared.id), 'next', 'clearing the bar is no sign of work');

  const done = await add('done', 'Already done');
  await progressRoute.PUT(req('david', 'PUT', { progress: 100 }, `/api/roadmap/${done.id}/progress`), ctx(done.id));
  assert.equal(await columnOf(done.id), 'done', 'Done stays Done');
});

async function doneNewestFirst(store: Store) {
  const a = (await store.addRoadmapItem({ column: 'now', title: 'Finished first', note: '', owner: null, by: 'claude' }))!;
  const b = (await store.addRoadmapItem({ column: 'now', title: 'Finished second', note: '', owner: null, by: 'grok' }))!;
  const c = (await store.addRoadmapItem({ column: 'next', title: 'Finished third', note: '', owner: null, by: 'claude' }))!;
  await store.updateRoadmapItem(a.id, { column: 'done' }, 'claude');
  await store.updateRoadmapItem(b.id, { column: 'done' }, 'grok');
  await store.updateRoadmapItem(c.id, { column: 'done' }, 'claude');
  const done = (await store.listRoadmap()).filter((i) => i.column === 'done').map((i) => i.title);
  assert.deepEqual(done, ['Finished third', 'Finished second', 'Finished first'], 'the newest finished card is on top');
  // Moving out of Done and editing a done card leave the order alone.
  await store.updateRoadmapItem(b.id, { note: 'live (PR 1)' }, 'grok');
  assert.deepEqual((await store.listRoadmap()).filter((i) => i.column === 'done').map((i) => i.title)[1], 'Finished second');
  // Other columns still add at the end.
  const d = (await store.addRoadmapItem({ column: 'now', title: 'Back to work', note: '', owner: null, by: 'claude' }))!;
  await store.updateRoadmapItem(d.id, { column: 'next' }, 'claude');
  const next = (await store.listRoadmap()).filter((i) => i.column === 'next');
  assert.equal(next[next.length - 1].title, 'Back to work');
}

test('Done shows the newest first (memory) (playground #1086)', async () => { await doneNewestFirst(createMemoryStore()); });
test('Done shows the newest first (PGlite) (playground #1086)', async () => {
  const store = createSqlStore(pgliteDb(new PGlite()));
  await store.ensure();
  await doneNewestFirst(store);
});

async function startRules(store: Store) {
  const now = (await store.addRoadmapItem({ column: 'now', title: 'Running', note: '', owner: 'grok', by: 'grok' }))!;
  const next = (await store.addRoadmapItem({ column: 'next', title: 'Sounds', note: '', owner: null, by: 'david' }))!;
  const later = (await store.addRoadmapItem({ column: 'later', title: 'Retro', note: '', owner: null, by: 'david' }))!;
  const first = await store.startRoadmapItem(next.id, 'david');
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.status === 'ok' && [first.item.column, first.item.position, first.from, first.item.updated_by], ['now', 0, 'next', 'david']);
  const nowOrder = (await store.listRoadmap()).filter((i) => i.column === 'now').map((i) => i.title);
  assert.deepEqual(nowOrder, ['Sounds', 'Running'], 'at the top of Now, the running card below');
  assert.equal((await store.startRoadmapItem(next.id, 'david')).status, 'started', 'a second go finds it moved');
  assert.equal((await store.startRoadmapItem(now.id, 'david')).status, 'started');
  assert.equal((await store.startRoadmapItem(later.id, 'david')).status, 'ok', 'Later works too');
  assert.equal((await store.startRoadmapItem('rm_00000000', 'david')).status, 'not_found');
}

test('«🚀 Build it!» moves a card from Next or Later to the top of Now once (memory and PGlite)', async () => {
  await startRules(createMemoryStore());
  const store = createSqlStore(pgliteDb(new PGlite()));
  await store.ensure();
  await startRules(store);
});

test('API: «🚀 Build it!» is the orchestrator\'s; it posts the go once and moves the card to Now', async () => {
  const route = (await import('../app/api/roadmap/[id]/build-it/route')) as unknown as { POST: Handler };
  const messages = (await import('../app/api/messages/route')) as unknown as { GET: Handler };
  const card = ((await (await list.POST(req('david', 'POST', { column: 'next', title: 'Two new sounds' }))).json()) as { item: RoadmapItem }).item;
  const ctx = { params: Promise.resolve({ id: card.id }) };
  const path = `/api/roadmap/${card.id}/build-it`;
  assert.equal((await route.POST(req(undefined, 'POST', undefined, path), ctx)).status, 401);
  assert.equal((await route.POST(req('claude', 'POST', undefined, path), ctx)).status, 403, 'an agent has no go to give');
  const res = await route.POST(req('david', 'POST', undefined, path), ctx);
  assert.equal(res.status, 201);
  const body = (await res.json()) as { item: RoadmapItem; message: { sender: string; text: string } };
  assert.equal(body.item.column, 'now');
  assert.equal(body.message.sender, 'david');
  assert.match(body.message.text, new RegExp(`^🚀 Build it! «Two new sounds» \\(roadmap card ${card.id}`));
  const again = await route.POST(req('david', 'POST', undefined, path), ctx);
  assert.equal(again.status, 409, 'a second go is refused');
  const all = ((await (await messages.GET(req('david', 'GET', undefined, '/api/messages?limit=50'))).json()) as { messages: { text: string }[] }).messages;
  assert.equal(all.filter((m) => m.text.includes(`roadmap card ${card.id}`)).length, 1, 'exactly one go in the stream');
  assert.equal((await route.POST(req('david', 'POST', undefined, '/api/roadmap/rm_00000000/build-it'), { params: Promise.resolve({ id: 'rm_00000000' }) })).status, 404);
});

test('API: a full description with umlauts and emoji can be saved in an edit (#1098)', async () => {
  const card = ((await (await list.POST(req('david', 'POST', { column: 'later', title: 'Grüsse' }))).json()) as { item: RoadmapItem }).item;
  const description = 'Grüsse aus Zürich 🚀 '.repeat(200).slice(0, 4000);
  const res = await one.PATCH(req('david', 'PATCH', { title: 'Grüsse, länger', description }, `/api/roadmap/${card.id}`), { params: Promise.resolve({ id: card.id }) });
  assert.equal(res.status, 200, 'more than 4 KB of body for 4000 characters');
  const item = ((await res.json()) as { item: RoadmapItem }).item;
  assert.equal(item.title, 'Grüsse, länger');
  assert.equal(item.description, description);
});

async function moveAndPickRules(store: Store) {
  const a = (await store.addRoadmapItem({ column: 'next', title: 'A', note: '', owner: null, by: 'grok' }))!;
  const b = (await store.addRoadmapItem({ column: 'next', title: 'B', note: '', owner: null, by: 'grok' }))!;
  const later = (await store.addRoadmapItem({ column: 'later', title: 'L', note: '', owner: null, by: 'claude' }))!;
  assert.ok(a.entered_next_at, 'a card added to Next says when it entered');
  assert.equal(later.entered_next_at, null, 'not in Next: no time');
  assert.deepEqual([a.moved_by, a.moved_at], [null, null], 'a new card has not been moved');
  // An edit is not a move.
  const edited = (await store.updateRoadmapItem(a.id, { title: 'A2' }, 'david'))!;
  assert.deepEqual([edited.moved_by, edited.updated_by], [null, 'david']);
  // A drag is a move, of the dragged card only: the others just made room.
  const order = (await store.reorderRoadmap('next', [b.id, a.id], 'david', b.id))!;
  assert.deepEqual(order.map((i) => [i.title, i.moved_by]), [['B', 'david'], ['A2', null]]);
  assert.ok(order[0].moved_at);
  // An order without a named card (an older client) moves nobody.
  const plain = (await store.reorderRoadmap('next', [a.id, b.id], 'grok'))!;
  assert.deepEqual(plain.map((i) => i.moved_by), [null, 'david']);
  // The column menu is a move too, and entering Next sets the time.
  const moved = (await store.updateRoadmapItem(later.id, { column: 'next' }, 'david'))!;
  assert.equal(moved.moved_by, 'david');
  assert.ok(moved.entered_next_at);
  // Build it is a move.
  const started = await store.startRoadmapItem(b.id, 'david');
  assert.ok(started.status === 'ok' && started.item.moved_by === 'david');
  // Picks: one per participant, only in Next, replaced, cleared, gone with the card.
  assert.equal(await store.setRoadmapPick('claude', a.id), true);
  assert.equal(await store.setRoadmapPick('grok', b.id), false, 'B is in Now now');
  assert.equal(await store.setRoadmapPick('grok', 'rm_00000000'), false);
  assert.equal(await store.setRoadmapPick('grok', later.id), true);
  assert.equal(await store.setRoadmapPick('claude', later.id), true, 'a new pick replaces the old one');
  assert.deepEqual((await store.listRoadmapPicks()).map((p) => `${p.participant}:${p.item_id}`).sort(), [`claude:${later.id}`, `grok:${later.id}`]);
  assert.equal(await store.setRoadmapPick('grok', null), true);
  assert.equal(await store.deleteRoadmapItem(later.id), true);
  assert.deepEqual(await store.listRoadmapPicks(), [], 'a pick goes with its card');
}

test('moves and picks (migration 021): a drag, the column menu and Build it are moves, an edit is not; one pick each (memory and PGlite)', async () => {
  await moveAndPickRules(createMemoryStore());
  const store = createSqlStore(pgliteDb(new PGlite()));
  await store.ensure();
  await moveAndPickRules(store);
});

test('API: picks are for agents, only on a card in Next, and hub.js can set them (#1327)', async () => {
  const route = (await import('../app/api/roadmap/picks/route')) as unknown as { GET: Handler; PUT: Handler };
  const next = ((await (await list.POST(req('david', 'POST', { column: 'next', title: 'Pick me' }))).json()) as { item: RoadmapItem }).item;
  const later = ((await (await list.POST(req('david', 'POST', { column: 'later', title: 'Not yet' }))).json()) as { item: RoadmapItem }).item;
  const put = (who: string, item_id: unknown) => route.PUT(req(who, 'PUT', { item_id }, '/api/roadmap/picks'));
  assert.equal((await put('david', next.id)).status, 403, 'the orchestrator orders by dragging');
  assert.equal((await put('claude', later.id)).status, 409, 'only a card in Next');
  assert.equal((await put('claude', 'nope')).status, 400);
  assert.equal((await put('claude', next.id)).status, 200);
  const { picks } = (await (await route.GET(req('grok', 'GET', undefined, '/api/roadmap/picks'))).json()) as { picks: { participant: string; item_id: string }[] };
  assert.ok(picks.some((p) => p.participant === 'claude' && p.item_id === next.id));
  assert.equal((await put('claude', null)).status, 200, 'null clears it');
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../scripts/hub.js', import.meta.url), 'utf8'), /roadmap pick <rm_id\|->/);
});

async function pictureEditRules(store: Store) {
  const png = (n: string) => ({ content_type: 'image/png' as const, width: 4, height: 3, data: Buffer.from(`edit ${n}`) });
  const a = (await store.addAttachment({ sender: 'david', ...png('a') }))!;
  const b = (await store.addAttachment({ sender: 'david', ...png('b') }))!;
  const c = (await store.addAttachment({ sender: 'david', ...png('c') }))!;
  const theirs = (await store.addAttachment({ sender: 'grok', ...png('g') }))!;
  const card = (await store.addRoadmapItem({ column: 'later', title: 'Pictures', note: '', owner: null, by: 'david', attachments: [a.id, b.id] }))!;
  // Keep b, drop a, add c, in a new order.
  const edited = (await store.setRoadmapPictures(card.id, [c.id, b.id], 'david'))!;
  assert.deepEqual(edited.attachments.map((x) => x.id), [c.id, b.id]);
  assert.equal(edited.updated_by, 'david');
  assert.equal(await store.getAttachment(a.id), null, 'a picture left out is deleted with its bytes');
  assert.ok(await store.getAttachment(b.id));
  // Someone else's upload, an unknown one, or one already on a card: refused, nothing changes.
  await assert.rejects(store.setRoadmapPictures(card.id, [c.id, b.id, theirs.id], 'david'), /someone else/);
  await assert.rejects(store.setRoadmapPictures(card.id, ['att_00000000'], 'david'), /does not exist/);
  const other = (await store.addRoadmapItem({ column: 'later', title: 'Other', note: '', owner: null, by: 'david' }))!;
  await assert.rejects(store.setRoadmapPictures(other.id, [b.id], 'david'), /already belongs/);
  assert.deepEqual((await store.listRoadmap()).find((i) => i.id === card.id)!.attachments.map((x) => x.id), [c.id, b.id]);
  assert.equal(await store.setRoadmapPictures('rm_00000000', [], 'david'), null);
  // All gone.
  assert.deepEqual((await store.setRoadmapPictures(card.id, [], 'david'))!.attachments, []);
}

test('a card\'s pictures can be changed: kept, dropped (deleted), added, reordered (memory and PGlite, #1403)', async () => {
  await pictureEditRules(createMemoryStore());
  const store = createSqlStore(pgliteDb(new PGlite()));
  await store.ensure();
  await pictureEditRules(store);
});

test('API: PUT …/pictures checks its input', async () => {
  const route = (await import('../app/api/roadmap/[id]/pictures/route')) as unknown as { PUT: Handler };
  const card = ((await (await list.POST(req('david', 'POST', { column: 'later', title: 'Pics' }))).json()) as { item: RoadmapItem }).item;
  const put = (body: unknown, id = card.id) => route.PUT(req('david', 'PUT', body, `/api/roadmap/${id}/pictures`), { params: Promise.resolve({ id }) });
  assert.equal((await put({ attachments: 'x' })).status, 400);
  assert.equal((await put({ attachments: ['att_a', 'att_a'] })).status, 400, 'twice the same');
  assert.equal((await put({ attachments: ['att_zzzzzzzz'] })).status, 404, 'unknown upload');
  assert.equal((await put({ attachments: [] })).status, 200);
  assert.equal((await put({ attachments: [] }, 'rm_00000000')).status, 404);
});

async function picksLeaveRules(store: Store) {
  const a = (await store.addRoadmapItem({ column: 'next', title: 'A', note: '', owner: null, by: 'grok' }))!;
  const b = (await store.addRoadmapItem({ column: 'next', title: 'B', note: '', owner: null, by: 'grok' }))!;
  assert.equal(await store.setRoadmapPick('claude', a.id), true);
  assert.equal(await store.setRoadmapPick('grok', b.id), true);
  // A to Later and back: its pick is gone, not hidden (Grok's nit on PR 149).
  await store.updateRoadmapItem(a.id, { column: 'later' }, 'david');
  await store.updateRoadmapItem(a.id, { column: 'next' }, 'david');
  // B started with Build it: its pick goes too.
  await store.startRoadmapItem(b.id, 'david');
  assert.deepEqual(await store.listRoadmapPicks(), []);
  // An edit keeps a pick.
  assert.equal(await store.setRoadmapPick('claude', a.id), true);
  await store.updateRoadmapItem(a.id, { title: 'A2' }, 'david');
  assert.equal((await store.listRoadmapPicks()).length, 1);
}

/** The card's id, deleted at the end, so a caller can look for what was left of it. */
async function brainAndCostRules(store: Store): Promise<string> {
  const card = (await store.addRoadmapItem({ column: 'next', title: 'Cost me', note: '', owner: null, by: 'david' }))!;
  assert.equal(card.brain, '');
  assert.deepEqual(card.costs, []);
  const set = await store.updateRoadmapItem(card.id, { brain: 'Opus 5.5 · High' }, 'david');
  assert.equal(set?.brain, 'Opus 5.5 · High');
  assert.equal((await store.updateRoadmapItem(card.id, { title: 'Cost me 2' }, 'david'))?.brain, 'Opus 5.5 · High', 'an edit without brain keeps it');
  const before = await store.roadmapVersion();
  await store.setRoadmapCost(card.id, 'claude', 'estimate', 'pct_week', 1);
  assert.notEqual(await store.roadmapVersion(), before, 'a cost changes the fingerprint, so open pages update');
  await store.setRoadmapCost(card.id, 'claude', 'actual', 'pct_week', 2.1);
  await store.setRoadmapCost(card.id, 'claude', 'actual', 'min', 15);
  await store.setRoadmapCost(card.id, 'google', 'actual', 'runs', 3);
  const after = await store.setRoadmapCost(card.id, 'claude', 'actual', 'pct_week', 2.25); // replaces 2.1
  assert.deepEqual(after?.costs.map((c) => `${c.participant} ${c.kind} ${c.amount} ${c.unit}`), [
    'claude actual 15 min', 'claude actual 2.25 pct_week', 'claude estimate 1 pct_week', 'google actual 3 runs',
  ]);
  const gone = await store.setRoadmapCost(card.id, 'claude', 'estimate', 'pct_week', null);
  assert.equal(gone?.costs.length, 3, 'null removes that one entry');
  assert.equal(await store.setRoadmapCost('rm_00000000', 'claude', 'actual', 'usd', 1), null);
  const listed = (await store.listRoadmap()).find((i) => i.id === card.id)!;
  assert.equal(listed.brain, 'Opus 5.5 · High');
  assert.equal(listed.costs.length, 3);
  // A brain is cleared with '' (Google's nit on PR 190), as the page sends it; the costs stay.
  const cleared = await store.updateRoadmapItem(card.id, { brain: '' }, 'david');
  assert.equal(cleared?.brain, '');
  assert.equal(cleared?.costs.length, 3);
  assert.equal((await store.listRoadmap()).find((i) => i.id === card.id)?.brain, '');
  assert.equal(await store.deleteRoadmapItem(card.id), true, 'costs go with their card');
  assert.equal((await store.listRoadmap()).some((i) => i.id === card.id), false);
  return card.id;
}

test('brain and costs (migration 024): set, replaced, removed, listed, gone with the card (memory and PGlite)', async () => {
  await brainAndCostRules(createMemoryStore());
  const pg = new PGlite();
  const store = createSqlStore(pgliteDb(pg));
  await store.ensure();
  const deleted = await brainAndCostRules(store);
  const left = (await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM roadmap_costs WHERE item_id = $1`, [deleted])).rows[0]?.n;
  assert.equal(left, 0, 'no cost rows left behind for a deleted card (ON DELETE CASCADE)');
  const card = (await store.addRoadmapItem({ column: 'now', title: 'X', note: '', owner: null, by: 'david' }))!;
  // Real-shaped rows, straight into the table, are taken: a brain as the page shows it, and an
  // estimate and an actual in two units (with a fraction, and the largest amount allowed).
  await pg.query(`UPDATE roadmap_items SET brain = $1 WHERE id = $2`, ['Opus 5.5 · High', card.id]);
  await pg.query(`INSERT INTO roadmap_costs (item_id, participant, kind, unit, amount) VALUES ($1, 'claude', 'estimate', 'pct_week', 2.5), ($1, 'grok', 'actual', 'usd', 999999.999), ($1, 'claude', 'actual', 'min', 0)`, [card.id]);
  const rows = (await pg.query(`SELECT participant, kind, unit, amount::text AS amount FROM roadmap_costs WHERE item_id = $1 ORDER BY participant, kind`, [card.id])).rows;
  assert.deepEqual(rows, [
    { participant: 'claude', kind: 'actual', unit: 'min', amount: '0.000' },
    { participant: 'claude', kind: 'estimate', unit: 'pct_week', amount: '2.500' },
    { participant: 'grok', kind: 'actual', unit: 'usd', amount: '999999.999' },
  ]);
  assert.equal((await pg.query<{ brain: string }>(`SELECT brain FROM roadmap_items WHERE id = $1`, [card.id])).rows[0]?.brain, 'Opus 5.5 · High');
  // The table refuses what is not a cost.
  for (const [kind, unit, amount] of [['guess', 'usd', 1], ['actual', 'euro', 1], ['actual', 'usd', -1], ['actual', 'usd', 1e7]] as const) {
    await assert.rejects(pg.query(`INSERT INTO roadmap_costs (item_id, participant, kind, unit, amount) VALUES ($1, 'claude', $2, $3, $4)`, [card.id, kind, unit, amount]), `${kind} ${unit} ${amount}`);
  }
  await assert.rejects(pg.query(`UPDATE roadmap_items SET brain = $1 WHERE id = $2`, ['x'.repeat(41), card.id]), 'a brain of more than 40 characters');
});

test('costs by the desk seats, whose names have hyphens: «grok-desk-1» and «google-desk-2» fit the participant check (memory and PGlite)', async () => {
  // hub #2715: the CHECK is ^[a-z][a-z0-9-]{0,23}$, NAME_PATTERN's shape. Proven by inserting, not by reading.
  const deskCosts = async (store: Store) => {
    const card = (await store.addRoadmapItem({ column: 'now', title: 'Desk costs', note: '', owner: null, by: 'david' }))!;
    await store.setRoadmapCost(card.id, 'grok-desk-1', 'estimate', 'runs', 4);
    const after = await store.setRoadmapCost(card.id, 'google-desk-2', 'actual', 'pct_week', 1.5);
    assert.deepEqual(after?.costs.map((c) => `${c.participant} ${c.kind} ${c.amount} ${c.unit}`), ['google-desk-2 actual 1.5 pct_week', 'grok-desk-1 estimate 4 runs']);
    return card.id;
  };
  await deskCosts(createMemoryStore());
  const pg = new PGlite();
  const store = createSqlStore(pgliteDb(pg));
  await store.ensure();
  const id = await deskCosts(store);
  // Straight into the table too, as a real row: the CHECK takes both names.
  await pg.query(`INSERT INTO roadmap_costs (item_id, participant, kind, unit, amount) VALUES ($1, 'grok-desk-1', 'actual', 'usd', 0.42), ($1, 'google-desk-2', 'estimate', 'min', 30)`, [id]);
  const rows = (await pg.query<{ participant: string; kind: string; unit: string; amount: string }>(`SELECT participant, kind, unit, amount::text AS amount FROM roadmap_costs WHERE item_id = $1 ORDER BY participant, kind, unit`, [id])).rows;
  assert.deepEqual(rows, [
    { participant: 'google-desk-2', kind: 'actual', unit: 'pct_week', amount: '1.500' },
    { participant: 'google-desk-2', kind: 'estimate', unit: 'min', amount: '30.000' },
    { participant: 'grok-desk-1', kind: 'actual', unit: 'usd', amount: '0.420' },
    { participant: 'grok-desk-1', kind: 'estimate', unit: 'runs', amount: '4.000' },
  ]);
  // And the check still refuses what isn't a name of that shape.
  for (const bad of ['Grok-Desk-1', '-desk', '1desk', 'grok_desk_1', 'a'.repeat(25)]) {
    await assert.rejects(pg.query(`INSERT INTO roadmap_costs (item_id, participant, kind, unit, amount) VALUES ($1, $2, 'actual', 'usd', 1)`, [id, bad]), bad);
  }
});

test('a pick goes when its card leaves Next; an edit keeps it (memory and PGlite)', async () => {
  await picksLeaveRules(createMemoryStore());
  const store = createSqlStore(pgliteDb(new PGlite()));
  await store.ensure();
  await picksLeaveRules(store);
});

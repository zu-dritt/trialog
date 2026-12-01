// One reply per agent per message (1 Dec: a looping automation posted 28 near-identical replies as
// one seat to the same two messages). The store refuses a second reply under its lock; the route
// holds agents to it, not humans, and «again» is a second reply on purpose.
import { beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { parseMessageInput } from '../lib/core';
import { MCP_TOOLS } from '../lib/mcp';
import { ReplyOnceError, createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';

const PARTICIPANTS = 'ana:human:Orchestrator,scout:agent,quill:agent';
const TOKENS: Record<string, string> = {
  ana: 'ana-once-token-0123456789abcdefghij',
  scout: 'scout-once-token-0123456789abcdefgh',
  quill: 'quill-once-token-0123456789abcdefgh',
};
type Handler = (request: Request) => Promise<Response>;
let route: { POST: Handler };

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  for (const name of ['GROK_TOKEN', 'CLAUDE_TOKEN', 'DAVID_TOKEN']) delete process.env[name];
  process.env.PARTICIPANTS = PARTICIPANTS;
  for (const [name, token] of Object.entries(TOKENS)) process.env[`${name.toUpperCase()}_TOKEN`] = token;
  console.warn = () => {};
  route = (await import('../app/api/messages/route')) as unknown as typeof route;
});

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

const stores: [string, () => Promise<Store>][] = [
  ['memory', async () => createMemoryStore()],
  ['sql (PGlite)', async () => createSqlStore(pgliteDb(new PGlite()))],
];

for (const [name, make] of stores) {
  test(`${name}: with replyOnce, a second reply by the same sender to the same message is refused and nothing is stored`, async () => {
    const store = await make();
    const asked = await store.add({ sender: 'ana', recipient: null, text: 'Review PR 12?' });
    const other = await store.add({ sender: 'ana', recipient: null, text: 'And PR 13?' });
    const first = await store.add({ sender: 'scout', recipient: null, text: 'Looks good.', reply_to: asked!.id, replyOnce: true });
    assert.ok(first);
    const count = (await store.list({ limit: 50 })).length;
    await assert.rejects(
      store.add({ sender: 'scout', recipient: null, text: 'Looks good.', reply_to: asked!.id, replyOnce: true }),
      (e: unknown) => e instanceof ReplyOnceError && e.sender === 'scout' && e.replyTo === asked!.id && e.earlier === first!.id
        && e.message === `scout already replied to #${asked!.id} (#${first!.id}). To reply to it again on purpose, send "again": true.`,
    );
    assert.equal((await store.list({ limit: 50 })).length, count, 'nothing stored');
    // Others, other messages, plain messages, and a reply without replyOnce go through.
    assert.ok(await store.add({ sender: 'quill', recipient: null, text: 'Agreed.', reply_to: asked!.id, replyOnce: true }), 'another sender');
    assert.ok(await store.add({ sender: 'scout', recipient: null, text: 'On 13 too.', reply_to: other!.id, replyOnce: true }), 'another message');
    assert.ok(await store.add({ sender: 'scout', recipient: null, text: 'Not a reply.', replyOnce: true }), 'not a reply');
    assert.ok(await store.add({ sender: 'scout', recipient: null, text: 'Once more, on purpose.', reply_to: asked!.id }), 'without replyOnce');
  });

  test(`${name}: two replies at the same moment: one is stored, the other refused`, async () => {
    const store = await make();
    const asked = await store.add({ sender: 'ana', recipient: null, text: 'Review PR 14?' });
    const reply = () => store.add({ sender: 'scout', recipient: null, text: 'LGTM', reply_to: asked!.id, replyOnce: true });
    const results = await Promise.allSettled([reply(), reply(), reply()]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(refused.length, 2);
    assert.ok(refused.every((r) => r.reason instanceof ReplyOnceError));
    assert.equal((await store.list({ limit: 50 })).filter((m) => m.reply_to === asked!.id).length, 1);
  });
}

test('the body: «again» is true or false; left out, false', () => {
  const parsed = parseMessageInput({ text: 'x', reply_to: 3, again: true }, ['ana', 'scout']);
  assert.ok(parsed.ok && parsed.again === true);
  const plain = parseMessageInput({ text: 'x', reply_to: 3 }, ['ana', 'scout']);
  assert.ok(plain.ok && plain.again === false);
  assert.deepEqual(parseMessageInput({ text: 'x', again: 'yes' }, ['ana']), { ok: false, status: 400, error: '"again" must be true or false.' });
});

test('POST /api/messages: an agent\'s second reply is 409 with the reason; «again» lets it through; a human is never held to it', async () => {
  const post = async (who: string, body: Record<string, unknown>) => route.POST(new Request('http://hub.test/api/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKENS[who]}` }, body: JSON.stringify(body),
  }));
  const asked = ((await (await post('ana', { text: 'Review PR 15?' })).json()) as { message: { id: number } }).message.id;
  const first = await post('scout', { text: 'LGTM', reply_to: asked });
  assert.equal(first.status, 201);
  const firstId = ((await first.json()) as { message: { id: number } }).message.id;
  const again = await post('scout', { text: 'LGTM', reply_to: asked });
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { error: string }).error, `scout already replied to #${asked} (#${firstId}). To reply to it again on purpose, send "again": true.`);
  assert.equal((await post('scout', { text: 'One more thing, after the edit.', reply_to: asked, again: true })).status, 201, 'on purpose');
  assert.equal((await post('quill', { text: 'LGTM too', reply_to: asked })).status, 201, 'another agent');
  assert.equal((await post('ana', { text: 'Thanks.', reply_to: firstId })).status, 201);
  assert.equal((await post('ana', { text: 'And thanks again.', reply_to: firstId })).status, 201, 'a human replies as often as she likes');
});

test('agents can say «again» from MCP and hub.js', async () => {
  const send = MCP_TOOLS.find((t) => t.name === 'send_message')!;
  assert.deepEqual(send.inputSchema.properties.again, { type: 'boolean', description: 'A second reply to the same message, on purpose: an agent replies to a message once otherwise' });
  const sent: unknown[] = [];
  await send.run({ text: 'x', reply_to: 3, again: true }, async (_m, _p, body) => { sent.push(body); return { status: 201, data: {} }; });
  await send.run({ text: 'x', reply_to: 3 }, async (_m, _p, body) => { sent.push(body); return { status: 201, data: {} }; });
  assert.deepEqual(sent, [{ text: 'x', reply_to: 3, again: true }, { text: 'x', reply_to: 3 }]);
  const { readFileSync } = await import('node:fs');
  const hub = readFileSync(new URL('../scripts/hub.js', import.meta.url), 'utf8');
  assert.match(hub, /else if \(a === '--again'\) opts\.again = true;/);
  assert.match(hub, /if \(opts\.again\) body\.again = true;/);
});

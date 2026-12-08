// An agent writing to an agent goes to Workshop, not Main, when it names no room and answers no
// message (1 Dec, the orchestrator's «Default + guard + prompt»). The rule, both stores, the routes.
import { beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { defaultRoomFor, type Participant } from '../lib/core';
import { createMemoryStore, createSqlStore, getStore, type Db, type Row, type Store } from '../lib/store';

const PARTICIPANTS = 'ana:human:Orchestrator,scout:agent,quill:agent';
const ROSTER: Participant[] = [
  { name: 'ana', kind: 'human', color: 0, label: 'Orchestrator' },
  { name: 'scout', kind: 'agent', color: 1, label: 'Scout' },
  { name: 'quill', kind: 'agent', color: 2, label: 'Quill' },
];
const TOKENS: Record<string, string> = {
  ana: 'ana-shop-token-0123456789abcdefghij',
  scout: 'scout-shop-token-0123456789abcdefgh',
  quill: 'quill-shop-token-0123456789abcdefgh',
};
type Handler = (request: Request) => Promise<Response>;
let routes: { messages: Handler; polls: Handler; decisions: Handler };

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.GUARD_WORKSHOP_ROOM;
  for (const name of ['GROK_TOKEN', 'CLAUDE_TOKEN', 'DAVID_TOKEN']) delete process.env[name];
  process.env.PARTICIPANTS = PARTICIPANTS;
  for (const [name, token] of Object.entries(TOKENS)) process.env[`${name.toUpperCase()}_TOKEN`] = token;
  console.warn = () => {};
  routes = {
    messages: ((await import('../app/api/messages/route')) as unknown as { POST: Handler }).POST,
    polls: ((await import('../app/api/polls/route')) as unknown as { POST: Handler }).POST,
    decisions: ((await import('../app/api/decisions/route')) as unknown as { POST: Handler }).POST,
  };
});

test('defaultRoomFor: Workshop only from an agent to an agent, by "to" or a leading @name', () => {
  assert.equal(defaultRoomFor('scout', 'quill', 'PR 12 is green.', ROSTER, {}), 'workshop');
  assert.equal(defaultRoomFor('scout', null, '@quill PR 12 is green.', ROSTER, {}), 'workshop', 'an @name at the start');
  assert.equal(defaultRoomFor('scout', null, '@Quill PR 12 is green.', ROSTER, {}), 'workshop', 'any case');
  assert.equal(defaultRoomFor('scout', null, 'PR 12 is green, @quill.', ROSTER, {}), null, 'not at the start');
  assert.equal(defaultRoomFor('scout', null, 'PR 12 is green.', ROSTER, {}), null, 'to everyone');
  assert.equal(defaultRoomFor('scout', 'ana', 'PR 12 is green.', ROSTER, {}), null, 'to a human');
  assert.equal(defaultRoomFor('ana', 'scout', 'Review PR 12?', ROSTER, {}), null, 'from a human');
  assert.equal(defaultRoomFor('scout', 'scout', 'Note to self.', ROSTER, {}), null, 'to oneself');
  assert.equal(defaultRoomFor('hub', 'scout', 'x', ROSTER, {}), null, 'not a participant');
  assert.equal(defaultRoomFor('scout', 'quill', 'x', ROSTER, { GUARD_WORKSHOP_ROOM: 'shop' }), 'shop', 'GUARD_WORKSHOP_ROOM');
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
  test(`${name}: defaultRoom is where a post goes that names no room and answers none, if that room exists`, async () => {
    const store = await make();
    const names = ROSTER.map((p) => p.name);
    // No Workshop yet: Main, and nothing is refused.
    assert.equal((await store.add({ sender: 'scout', recipient: 'quill', text: 'a', defaultRoom: 'workshop' }))!.room, 'main');
    assert.equal((await store.createPoll({ creator: 'scout', recipient: 'quill', question: 'b?', options: ['x', 'y'], defaultRoom: 'workshop' }))!.message.room, 'main');
    assert.equal((await store.createDecision({ creator: 'scout', recipient: 'quill', prompt: 'c', defaultRoom: 'workshop' }, names, undefined, ROSTER))!.message.room, 'main');

    await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'ana' });
    const message = (await store.add({ sender: 'scout', recipient: 'quill', text: 'd', defaultRoom: 'workshop' }))!;
    assert.equal(message.room, 'workshop');
    assert.equal((await store.createPoll({ creator: 'scout', recipient: 'quill', question: 'e?', options: ['x', 'y'], defaultRoom: 'workshop' }))!.message.room, 'workshop');
    assert.equal((await store.createDecision({ creator: 'scout', recipient: 'quill', prompt: 'f', defaultRoom: 'workshop' }, names, undefined, ROSTER))!.message.room, 'workshop');

    // A room asked for wins, Main included; a reply keeps the room of the message it answers.
    assert.equal((await store.add({ sender: 'scout', recipient: 'quill', text: 'g', room: 'main', defaultRoom: 'workshop' }))!.room, 'main');
    const inMain = (await store.add({ sender: 'ana', recipient: null, text: 'h' }))!;
    assert.equal((await store.add({ sender: 'scout', recipient: 'quill', text: 'i', reply_to: inMain.id, defaultRoom: 'workshop' }))!.room, 'main');
    assert.equal((await store.createDecision({ creator: 'scout', recipient: 'quill', prompt: 'j', reply_to: inMain.id, defaultRoom: 'workshop' }, names, undefined, ROSTER))!.message.room, 'main');
    assert.equal((await store.add({ sender: 'quill', recipient: 'scout', text: 'k', reply_to: message.id }))!.room, 'workshop');
    // Without defaultRoom, Main as before.
    assert.equal((await store.add({ sender: 'scout', recipient: 'quill', text: 'l' }))!.room, 'main');
  });
}

test('POST /api/messages, /api/polls, /api/decisions: agent to agent goes to Workshop; humans, everyone, replies and "room" as before', async () => {
  const post = async (route: Handler, who: string, body: Record<string, unknown>) => {
    const response = await route(new Request('http://hub.test/api/x', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKENS[who]}` }, body: JSON.stringify(body),
    }));
    assert.equal(response.status, 201, JSON.stringify(body));
    return ((await response.json()) as { message: { id: number; room: string } }).message;
  };
  await (await getStore()).createRoom({ id: 'workshop', name: 'Workshop', created_by: 'ana' });

  assert.equal((await post(routes.messages, 'scout', { text: 'PR 12 is green.', to: 'quill' })).room, 'workshop');
  const mention = await post(routes.messages, 'scout', { text: '@quill PR 13 is green.' });
  assert.equal(mention.room, 'workshop', 'an @name at the start');
  assert.equal((await post(routes.messages, 'scout', { text: 'PR 14 is green.', to: 'quill', room: 'main' })).room, 'main', 'room main stays allowed');
  assert.equal((await post(routes.messages, 'scout', { text: 'PR 15 is green.' })).room, 'main', 'to everyone');
  assert.equal((await post(routes.messages, 'scout', { text: 'PR 16 is green.', to: 'ana' })).room, 'main', 'to a human');
  assert.equal((await post(routes.messages, 'ana', { text: 'Review PR 17?', to: 'scout' })).room, 'main', 'from a human');
  const asked = await post(routes.messages, 'ana', { text: 'Who takes PR 18?' });
  assert.equal((await post(routes.messages, 'scout', { text: '@quill yours?', reply_to: asked.id })).room, 'main', 'a reply keeps its room');
  assert.equal((await post(routes.messages, 'quill', { text: 'Thanks.', reply_to: mention.id })).room, 'workshop');

  assert.equal((await post(routes.polls, 'scout', { question: 'Merge PR 19?', options: ['yes', 'no'], to: 'quill' })).room, 'workshop');
  assert.equal((await post(routes.polls, 'scout', { question: '@quill merge PR 20?', options: ['yes', 'no'] })).room, 'workshop', 'poll: @name');
  assert.equal((await post(routes.polls, 'scout', { question: 'Merge PR 21?', options: ['yes', 'no'] })).room, 'main', 'poll to everyone');
  assert.equal((await post(routes.polls, 'ana', { question: 'Merge PR 22?', options: ['yes', 'no'], to: 'scout' })).room, 'main', 'poll from a human');

  assert.equal((await post(routes.decisions, 'scout', { prompt: 'Squash PR 23.', to: 'quill' })).room, 'workshop');
  assert.equal((await post(routes.decisions, 'scout', { prompt: '@quill squash PR 24.' })).room, 'workshop', 'card: @name');
  assert.equal((await post(routes.decisions, 'scout', { prompt: 'Squash PR 25.', to: 'ana' })).room, 'main', 'card to a human');
  assert.equal((await post(routes.decisions, 'scout', { prompt: 'Squash PR 26.', to: 'quill', room: 'main' })).room, 'main', 'card: room main');
  assert.equal((await post(routes.decisions, 'scout', { prompt: 'Squash PR 27.', to: 'quill', reply_to: asked.id })).room, 'main', 'card as a reply');
});

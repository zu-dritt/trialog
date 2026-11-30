// A message that mentions «@name» in its text wakes that agent too, even when it is addressed to
// someone else or to nobody (hub #2202, #2205). Never its own sender, never from the hub, and the
// guard still holds wake-ups back. The store list runs on PGlite and on the memory store.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import type { GuardLimit } from '../lib/guard';
import { parseParticipants } from '../lib/participants';
import { mentionPattern, mentions, whoToWake } from '../lib/shared';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';
import { PAUSED_ERROR, createWakeup } from '../lib/webhook';

const ROSTER = parseParticipants('ana:human,grok:agent,claude:agent,google:agent,ana-maria:agent');

test('«@name» counts anywhere in the text, in any case, but not glued to other letters', () => {
  assert.ok(mentions('@google look', 'google'));
  assert.ok(mentions('please, @Google: look', 'google'));
  assert.ok(mentions('(see @GOOGLE.)', 'google'));
  assert.ok(!mentions('mail me@google.com', 'google'), 'an address is not a mention');
  assert.ok(!mentions('@googlebot hi', 'google'));
  assert.ok(!mentions('@google_x hi', 'google'));
  assert.ok(!mentions('@ana-maria hi', 'ana'), '«ana-maria» is not «ana»');
  assert.ok(mentions('@ana-maria hi', 'ana-maria'));
  assert.ok(mentions('hi @ana- there', 'ana'), 'a trailing dash is punctuation');
});

test('a name that is not a name matches nothing, so it cannot inject a pattern', () => {
  for (const bad of ['.*', 'a|b', 'Google', 'ab)(', '']) {
    assert.equal(mentionPattern(bad), '(?!)', bad);
    assert.ok(!mentions('@a @b @Google @.* anything', bad), bad);
  }
});

test('a mention wakes that agent, besides the ones the message addresses', () => {
  assert.deepEqual(whoToWake({ sender: 'grok', recipient: 'claude', text: 'ask @google too' }, ROSTER), ['claude', 'google']);
  assert.deepEqual(whoToWake({ sender: 'grok', recipient: 'ana', text: 'fyi @Google' }, ROSTER), ['google'], 'to the human: the mentioned agent');
  assert.deepEqual(whoToWake({ sender: 'grok', recipient: null, text: 'hello' }, ROSTER), ['claude', 'google', 'ana-maria'], 'to everyone as before');
  assert.deepEqual(whoToWake({ sender: 'grok', recipient: 'claude', text: 'no mention' }, ROSTER), ['claude']);
  assert.deepEqual(whoToWake({ sender: 'grok', recipient: 'claude', text: '@ana-maria?' }, ROSTER), ['claude', 'ana-maria']);
  assert.deepEqual(whoToWake({ sender: 'grok', recipient: 'claude' }, ROSTER), ['claude'], 'no text, no mention');
});

test('the sender never wakes itself, and the hub wakes nobody, mention or not', () => {
  assert.deepEqual(whoToWake({ sender: 'grok', recipient: 'ana', text: 'I am @grok, hi' }, ROSTER), []);
  assert.deepEqual(whoToWake({ sender: 'grok', recipient: 'claude', text: '@grok @claude' }, ROSTER), ['claude']);
  assert.deepEqual(whoToWake({ sender: 'hub', recipient: null, text: 'Paused. @google, @grok' }, ROSTER), []);
  assert.deepEqual(whoToWake({ sender: 'hub', recipient: 'ana', text: '@google' }, ROSTER), []);
  assert.deepEqual(whoToWake({ sender: 'nobody', recipient: null, text: '@google' }, ROSTER), []);
});

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}
const STORES: [string, () => Promise<Store>][] = [
  ['sql (PGlite)', async () => createSqlStore(pgliteDb(new PGlite()))],
  ['memory', async () => createMemoryStore()],
];
const must = <T>(v: T | null | undefined): T => { assert.ok(v, 'expected a value'); return v; };

for (const [name, make] of STORES) {
  test(`${name}: the wake list has the messages that mention the caller`, async () => {
    const store = await make();
    const who = { participant: 'google', limit: 50, humans: ['ana'], agents: ['grok', 'claude', 'google', 'ana-maria'] };
    const toOther = must(await store.add({ sender: 'grok', recipient: 'claude', text: 'ask @Google to look' }));
    const toHuman = must(await store.add({ sender: 'claude', recipient: 'ana', text: 'done, thanks @google.' }));
    must(await store.add({ sender: 'grok', recipient: 'claude', text: 'nothing for the third one' }));
    must(await store.add({ sender: 'grok', recipient: 'claude', text: 'mail me@google.com or @googlebot' }));
    must(await store.add({ sender: 'grok', recipient: 'claude', text: '@ana-maria only' }));
    must(await store.add({ sender: 'hub', recipient: null, text: 'Paused. @google please wait' }));
    must(await store.add({ sender: 'google', recipient: 'claude', text: 'my own @google' }));
    const toAll = must(await store.add({ sender: 'grok', recipient: null, text: 'to everyone' }));
    const ids = (ms: { id: number }[]) => ms.map((m) => m.id);
    assert.deepEqual(ids(await store.listWakingMessages({ ...who, since: 0 })), [toOther.id, toHuman.id, toAll.id]);
    assert.deepEqual(ids(await store.listWakingMessages({ ...who, since: null })), [toOther.id, toHuman.id, toAll.id]);
    assert.deepEqual(ids(await store.listWakingMessages({ ...who, since: toOther.id })), [toHuman.id, toAll.id]);
  });

  test(`${name}: a mention wakes through the webhook, and the guard still holds it back`, async () => {
    const store = await make();
    const roster = parseParticipants('ana:human,grok:agent,google:agent');
    const sent: string[] = [];
    let tripped = null as GuardLimit | null;
    const wakeup = createWakeup({
      store, roster, sleep: async () => {}, debounceMs: 0, enforcePublicTarget: false,
      fallbackTargets: { google: { url: 'https://google.example/wake', secret: 'google-secret-0123456789' } },
      fetch: (async (url: string) => { sent.push(url); return new Response(null, { status: 204 }); }) as unknown as typeof fetch,
      guard: async () => tripped,
    });
    const mention = must(await store.add({ sender: 'grok', recipient: 'ana', text: 'maybe @google knows' }));
    assert.equal((await wakeup.onMessage(mention))?.status, 'delivered');
    assert.deepEqual(sent, ['https://google.example/wake']);

    const own = must(await store.add({ sender: 'google', recipient: 'ana', text: '@google again' }));
    assert.equal(await wakeup.onMessage(own), null, 'no self-wake');
    const notice = must(await store.add({ sender: 'hub', recipient: 'ana', text: 'Pause. @google @grok' }));
    assert.equal(await wakeup.onMessage(notice), null, 'a hub notice wakes nobody');
    assert.equal(sent.length, 1);

    tripped = 'in-a-row';
    const held = must(await store.add({ sender: 'grok', recipient: 'ana', text: '@google again' }));
    assert.equal((await wakeup.onMessage(held))?.status, 'paused');
    assert.equal(sent.length, 1);
    assert.deepEqual((await store.listWakes([held.id])).map((d) => [d.participant, d.status, d.error]), [['google', 'failed', PAUSED_ERROR]]);
  });
}

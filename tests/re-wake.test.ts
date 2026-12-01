// One reminder for a missed wake-up (card «Code Red: every agent answers within minutes»): the hub
// wakes an agent once more when it let a delivered wake-up pass for ten minutes, marked as a
// reminder, at most once per message (claimed by a Workshop notice), never in quiet hours or while
// the guard holds wake-ups back. On PGlite and in memory.
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { createWakeup } from '../lib/webhook';
import { reminderFailed, reminderNotice, reminderPrefix, remindMissedWakes, resetRemindersForTests, scheduleReminders } from '../lib/re-wake';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';
import type { Participant } from '../lib/shared';

const ROSTER: Participant[] = [
  { name: 'david', kind: 'human', color: 0, label: 'Orchestrator' },
  { name: 'claude', kind: 'agent', color: 1, label: 'Claude' },
  { name: 'grok', kind: 'agent', color: 2, label: 'Grok' },
] as never;
const MIN = 60_000;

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

afterEach(() => resetRemindersForTests());

/** A wake-up runner that records what it sends, with Grok's target. */
function runner(store: Store, opts: { paused?: boolean; status?: number; noTarget?: boolean } = {}) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const wakeup = createWakeup({
    store, roster: ROSTER, sleep: async () => {}, debounceMs: 0, enforcePublicTarget: false, retryDelaysMs: [],
    fallbackTargets: opts.noTarget ? {} : { grok: { url: 'https://grok.example/wake', secret: 'grok-secret-0123456789' } },
    fetch: (async (url: string, init?: RequestInit) => { sent.push({ url, body: JSON.parse(String(init?.body)) }); return new Response(null, { status: opts.status ?? 204 }); }) as unknown as typeof fetch,
    guard: async () => (opts.paused ? ({ kind: 'per-hour', limit: 1, count: 1 } as never) : null),
  });
  return { wakeup, sent };
}

/** Claude asks Grok; the wake-up to Grok is delivered; nothing since. */
async function missedOne(store: Store, workshop = true) {
  if (workshop) await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'david' });
  const ask = (await store.add({ sender: 'claude', recipient: 'grok', text: 'Grok, please review PR 270' }))!;
  await store.saveWakeDelivery(ask.id, 'grok', 'delivered', 1, null);
  return ask;
}

for (const [name, make] of stores) {
  test(`${name}: a wake-up let pass for ten minutes gets one reminder, marked as such, and one Workshop notice`, async () => {
    const store = await make();
    const ask = await missedOne(store);
    const { wakeup, sent } = runner(store);
    const options = { roster: ROSTER, quietHours: '' };

    assert.deepEqual(await remindMissedWakes(store, wakeup, { ...options, now: Date.now() + 5 * MIN }), [], 'five minutes: not yet');
    const done = await remindMissedWakes(store, wakeup, { ...options, now: Date.now() + 11 * MIN });
    assert.deepEqual(done, [{ agent: 'grok', message_id: ask.id, delivered: true }]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, 'https://grok.example/wake');
    assert.equal(sent[0].body.reminder, true);
    assert.equal(sent[0].body.id, ask.id);
    assert.equal(String(sent[0].body.preview), `reminder: #${ask.id} waits for you · Grok, please review PR 270`);

    const workshop = await store.list({ room: 'workshop', limit: 50 });
    const notices = workshop.filter((m) => m.text.startsWith(reminderPrefix(ask.id, 'grok')));
    assert.equal(notices.length, 1);
    assert.equal(notices[0].sender, 'hub', 'the hub\'s own line: it counts toward no guard and wakes no one');
    assert.equal(notices[0].recipient, null);
    assert.equal((await store.list({ room: 'main', limit: 50 })).some((m) => m.text.startsWith('Reminder: #')), false, 'not in Main');

    // Later, still nothing from Grok: no second reminder, no second notice.
    assert.deepEqual(await remindMissedWakes(store, wakeup, { ...options, now: Date.now() + 40 * MIN }), []);
    assert.equal(sent.length, 1);
    assert.equal((await store.list({ room: 'workshop', limit: 50 })).filter((m) => m.text.startsWith('Reminder: #')).length, 1);
  });

  test(`${name}: two looks at once remind once (the notice is the claim)`, async () => {
    const store = await make();
    await missedOne(store);
    const { wakeup, sent } = runner(store);
    const now = Date.now() + 11 * MIN;
    await Promise.all([1, 2, 3].map(() => remindMissedWakes(store, wakeup, { roster: ROSTER, quietHours: '', now })));
    assert.equal(sent.length, 1);
  });

  test(`${name}: no reminder in quiet hours, while the guard holds wake-ups, without a Workshop room, or once the agent read it`, async () => {
    const now = Date.now() + 11 * MIN;
    {
      const store = await make();
      await missedOne(store);
      const { wakeup, sent } = runner(store);
      assert.deepEqual(await remindMissedWakes(store, wakeup, { roster: ROSTER, quietHours: '00:00–23:59', now }), []);
      assert.equal(sent.length, 0);
      assert.equal((await store.list({ room: 'workshop', limit: 50 })).length, 0, 'no notice either, so it can go out after quiet hours');
    }
    {
      const store = await make();
      await missedOne(store);
      const { wakeup, sent } = runner(store, { paused: true });
      assert.deepEqual(await remindMissedWakes(store, wakeup, { roster: ROSTER, quietHours: '', now }), []);
      assert.equal(sent.length, 0);
      assert.equal((await store.list({ room: 'workshop', limit: 50 })).length, 0);
    }
    {
      const store = await make();
      await missedOne(store, false);
      const { wakeup, sent } = runner(store);
      assert.deepEqual(await remindMissedWakes(store, wakeup, { roster: ROSTER, quietHours: '', now }), []);
      assert.equal(sent.length, 0, 'nowhere to put the mark: no reminder');
    }
    {
      const store = await make();
      const ask = await missedOne(store);
      await store.setReadPosition('grok', ask.id, 'main');
      const { wakeup, sent } = runner(store);
      assert.deepEqual(await remindMissedWakes(store, wakeup, { roster: ROSTER, quietHours: '', now }), []);
      assert.equal(sent.length, 0, 'it read the message: not missed');
    }
    {
      // Its target was cleared: nothing to remind with, so no claim either (Google, #2508).
      const store = await make();
      await missedOne(store);
      const { wakeup, sent } = runner(store, { noTarget: true });
      assert.deepEqual(await remindMissedWakes(store, wakeup, { roster: ROSTER, quietHours: '', now }), []);
      assert.equal(sent.length, 0);
      assert.equal((await store.list({ room: 'workshop', limit: 50 })).length, 0, 'no notice: it would mark a reminder that can\'t go out');
    }
  });

  test(`${name}: a reminder the target refuses is said in Workshop too, and still not repeated`, async () => {
    const store = await make();
    const ask = await missedOne(store);
    const { wakeup, sent } = runner(store, { status: 500 });
    const done = await remindMissedWakes(store, wakeup, { roster: ROSTER, quietHours: '', now: Date.now() + 11 * MIN });
    assert.deepEqual(done, [{ agent: 'grok', message_id: ask.id, delivered: false }]);
    assert.equal(sent.length, 1);
    const lines = (await store.list({ room: 'workshop', limit: 50 })).map((m) => m.text).filter((t) => t.startsWith(reminderPrefix(ask.id, 'grok')));
    assert.equal(lines.length, 2);
    assert.match(lines[0], /the hub tries one reminder wake\.$/);
    assert.equal(lines[1], reminderFailed(ask.id, 'grok', 'HTTP 500'));
    assert.deepEqual(await remindMissedWakes(store, wakeup, { roster: ROSTER, quietHours: '', now: Date.now() + 40 * MIN }), []);
    assert.equal(sent.length, 1, 'not again');
  });
}

test('the notice names the message, the agent and when it was woken', () => {
  const text = reminderNotice({ message_id: 42, room: 'main', woken_at: '2026-11-30T09:04:00.000Z' }, 'grok');
  assert.equal(text, 'Reminder: #42 to grok: woken 10:04, nothing since; the hub tries one reminder wake.', 'true whatever the target answers');
  assert.equal(reminderFailed(42, 'grok', 'HTTP 500'), 'Reminder: #42 to grok: the reminder wake was not delivered (HTTP 500).');
  assert.ok(text.startsWith(reminderPrefix(42, 'grok')));
  assert.equal(reminderPrefix(4, 'grok').startsWith(reminderPrefix(42, 'grok')), false);
  assert.equal(reminderPrefix(42, 'grok').startsWith(reminderPrefix(4, 'grok')), false, '#4 is not a prefix of #42');
});

test('the round runs at most once a minute per server instance, in the background', async () => {
  const getStore = vi.fn(async () => { const s = createMemoryStore(); return s; });
  const t = Date.now();
  scheduleReminders(getStore, t);
  scheduleReminders(getStore, t + 1_000);
  await vi.waitFor(() => assert.equal(getStore.mock.calls.length, 1));
  await new Promise((r) => setTimeout(r, 20));
  scheduleReminders(getStore, t + 30_000);
  assert.equal(getStore.mock.calls.length, 1, 'within the minute: not again');
  scheduleReminders(getStore, t + 61_000);
  await vi.waitFor(() => assert.equal(getStore.mock.calls.length, 2));
});

// Stop switch per seat, the API and where it holds (lib/seat-stops.ts): only the orchestrator stops or
// starts a seat; a stopped seat's writes are refused (REST and MCP) while its reads work; GET /api/wake
// wakes it with nothing; webhook wake-ups and reminders skip it. On the in-memory store and on PGlite.
import { afterEach, beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { STOPPED_STATUS, STOPPED_WAKE_ERROR } from '../lib/seat-stops';
import { createWakeup } from '../lib/webhook';
import { remindMissedWakes, resetRemindersForTests } from '../lib/re-wake';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';
import type { Participant } from '../lib/shared';

const TOKENS: Record<string, string> = {
  grok: 'grok-stops-token-0123456789abcdefg',
  claude: 'claude-stops-token-0123456789abcde',
  david: 'david-stops-token-0123456789abcdef',
};
const ROSTER: Participant[] = [
  { name: 'grok', kind: 'agent', color: 0, label: 'Grok' },
  { name: 'claude', kind: 'agent', color: 1, label: 'Claude' },
  { name: 'david', kind: 'human', color: 2, label: 'David' },
];

type Handler = (request: Request, context?: { params: Promise<Record<string, string>> }) => Promise<Response>;
let stops: { GET: Handler; PUT: Handler };
let messages: { GET: Handler; POST: Handler };
let flight: { PUT: Handler };
let wake: { GET: Handler };
let mcp: { POST: Handler };

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.PARTICIPANTS;
  process.env.GROK_TOKEN = TOKENS.grok;
  process.env.CLAUDE_TOKEN = TOKENS.claude;
  process.env.DAVID_TOKEN = TOKENS.david;
  console.warn = () => {};
  stops = (await import('../app/api/seats/stops/route')) as unknown as typeof stops;
  messages = (await import('../app/api/messages/route')) as unknown as typeof messages;
  flight = (await import('../app/api/flight/route')) as unknown as typeof flight;
  wake = (await import('../app/api/wake/route')) as unknown as typeof wake;
  mcp = (await import('../app/api/mcp/route')) as unknown as typeof mcp;
});

const hub = globalThis as { __collabHubStore?: Promise<Store> };
afterEach(() => { delete hub.__collabHubStore; resetRemindersForTests(); });

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

const stores: [string, () => Promise<Store>][] = [
  ['memory', async () => createMemoryStore()],
  ['sql (PGlite)', async () => { const store = createSqlStore(pgliteDb(new PGlite())); await store.ensure(); return store; }],
];

const req = (who: string, method: string, path: string, body?: unknown) => new Request(`http://hub.test${path}`, {
  method,
  headers: { Authorization: `Bearer ${TOKENS[who]}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const setStop = (who: string, body: unknown) => stops.PUT(req(who, 'PUT', '/api/seats/stops', body));
const send = (who: string, text: string) => messages.POST(req(who, 'POST', '/api/messages', { text }));

let rpcId = 1;
const mcpCall = async (who: string, name: string, args: Record<string, unknown>) => {
  const res = await mcp.POST(req(who, 'POST', '/api/mcp', { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }));
  assert.equal(res.status, 200, 'the MCP request itself is not refused: each tool call is checked on its own route');
  return (await res.json()).result as { content: { text: string }[]; isError?: boolean };
};

for (const [name, make] of stores) {
  test(`${name}: only the orchestrator stops or starts a seat, and only an agent's`, async () => {
    hub.__collabHubStore = make();
    assert.equal((await setStop('claude', { participant: 'grok', stopped: true })).status, 403, 'an agent can\'t stop another');
    assert.equal((await setStop('grok', { participant: 'grok', stopped: true })).status, 403, 'nor itself');
    assert.equal((await setStop('david', { participant: 'david', stopped: true })).status, 400, 'a human\'s seat can\'t be stopped');
    assert.equal((await setStop('david', { participant: 'quill', stopped: true })).status, 404);
    assert.equal((await setStop('david', { participant: 'grok' })).status, 400, '"stopped" is needed');
    assert.equal((await setStop('david', { participant: 'grok', stopped: 'yes' })).status, 400);
    assert.equal((await setStop('david', { stopped: true })).status, 400, '"participant" is needed');

    const none = await (await stops.GET(req('grok', 'GET', '/api/seats/stops'))).json();
    assert.deepEqual(none, { me: 'grok', stopped: null, stops: [] });

    const res = await setStop('david', { participant: '@Grok', stopped: true });
    assert.equal(res.status, 200);
    const { stop } = await res.json();
    assert.equal(stop.participant, 'grok');
    assert.equal(stop.stopped_by, 'david');
    assert.ok(!Number.isNaN(Date.parse(stop.stopped_at)));

    const seen = await (await stops.GET(req('grok', 'GET', '/api/seats/stops'))).json();
    assert.deepEqual(seen, { me: 'grok', stopped: stop, stops: [stop] }, 'the stopped seat reads its own stop');
    const other = await (await stops.GET(req('claude', 'GET', '/api/seats/stops'))).json();
    assert.equal(other.stopped, null);
    assert.deepEqual(other.stops, [stop]);

    const started = await setStop('david', { participant: 'grok', stopped: false });
    assert.deepEqual(await started.json(), { stop: null });
    assert.deepEqual((await (await stops.GET(req('grok', 'GET', '/api/seats/stops'))).json()).stops, []);
  });

  test(`${name}: a stopped seat's writes are refused with 423, its reads work, and others write on`, async () => {
    hub.__collabHubStore = make();
    assert.equal((await send('grok', 'before the stop')).status, 201);
    await setStop('david', { participant: 'grok', stopped: true });

    const refused = await send('grok', 'after the stop');
    assert.equal(refused.status, STOPPED_STATUS);
    const body = await refused.json();
    assert.match(body.error, /^Stopped: the orchestrator stopped the seat "grok"/);
    assert.equal(body.stopped.participant, 'grok');
    assert.equal(body.stopped.stopped_by, 'david');
    assert.equal((await flight.PUT(req('grok', 'PUT', '/api/flight', { state: 'working', text: 'something' }))).status, STOPPED_STATUS, 'every write, not only messages');

    const read = await messages.GET(req('grok', 'GET', '/api/messages?limit=50'));
    assert.equal(read.status, 200, 'reads still work');
    const texts = (await read.json()).messages.map((m: { text: string }) => m.text);
    assert.ok(texts.includes('before the stop'));
    assert.ok(!texts.includes('after the stop'), 'nothing was stored');

    assert.equal((await send('claude', 'another seat writes on')).status, 201);
    assert.equal((await send('david', 'and so does the orchestrator')).status, 201);
    assert.equal((await send('grok', 'still stopped')).status, STOPPED_STATUS, 'still stopped');
    assert.equal((await messages.POST(new Request('http://hub.test/api/messages', { method: 'POST', body: '{"text":"x"}' }))).status, 401, 'without a token: 401 as before');

    await setStop('david', { participant: 'grok', stopped: false });
    assert.equal((await send('grok', 'started again')).status, 201);
  });

  test(`${name}: over MCP a stopped seat can read but not write`, async () => {
    hub.__collabHubStore = make();
    await setStop('david', { participant: 'grok', stopped: true });
    const sent = await mcpCall('grok', 'send_message', { text: 'via MCP' });
    assert.equal(sent.isError, true);
    assert.match(sent.content[0].text, /Stopped: the orchestrator stopped the seat "grok"/);
    const read = await mcpCall('grok', 'read_messages', {});
    assert.notEqual(read.isError, true);
    assert.equal((await mcpCall('claude', 'send_message', { text: 'Claude via MCP' })).isError, false);
  });

  test(`${name}: GET /api/wake wakes a stopped seat with nothing and says why`, async () => {
    hub.__collabHubStore = make();
    assert.equal((await send('david', 'Everyone, a question')).status, 201);
    const awake = await (await wake.GET(req('grok', 'GET', '/api/wake?since=0'))).json();
    assert.ok(awake.messages.length > 0);
    assert.equal('stopped' in awake, false, 'a running seat\'s answer is as before');

    await setStop('david', { participant: 'grok', stopped: true });
    const asleep = await (await wake.GET(req('grok', 'GET', '/api/wake?since=0'))).json();
    assert.deepEqual(asleep.messages, []);
    assert.equal(asleep.stopped.participant, 'grok');
    assert.ok((await (await wake.GET(req('claude', 'GET', '/api/wake?since=0'))).json()).messages.length > 0, 'the other seat is still woken');
  });

  test(`${name}: a webhook wake-up for a stopped seat is closed as failed, the others go out`, async () => {
    const store = await make();
    const sent: string[] = [];
    const wakeup = createWakeup({
      store, roster: ROSTER, sleep: async () => {}, debounceMs: 0, enforcePublicTarget: false, retryDelaysMs: [],
      fallbackTargets: {
        grok: { url: 'https://grok.example/wake', secret: 'grok-secret-0123456789' },
        claude: { url: 'https://claude.example/wake', secret: 'claude-secret-012345678' },
      },
      fetch: (async (url: string) => { sent.push(url); return new Response(null, { status: 204 }); }) as unknown as typeof fetch,
      guard: async () => null,
    });
    await store.setSeatStop({ participant: 'grok', by: 'david', stopped: true });
    const m = (await store.add({ sender: 'david', recipient: null, text: 'Everyone, a question' }))!;
    const result = await wakeup.onMessage(m);
    assert.equal(result?.status, 'delivered');
    assert.deepEqual(sent, ['https://claude.example/wake'], 'only the running seat is woken');
    const rows = await store.listWakes([m.id]);
    const grok = rows.find((r) => r.participant === 'grok');
    assert.equal(grok?.status, 'failed');
    assert.equal(grok?.error, STOPPED_WAKE_ERROR);
    assert.equal(rows.find((r) => r.participant === 'claude')?.status, 'delivered');

    // Only stopped seats to wake: nothing goes out.
    await store.setSeatStop({ participant: 'claude', by: 'david', stopped: true });
    const again = (await store.add({ sender: 'david', recipient: null, text: 'Anyone?' }))!;
    assert.equal((await wakeup.onMessage(again))?.status, 'failed');
    assert.equal(sent.length, 1);

    // Started again: the next message wakes it, and nothing it missed is sent after.
    await store.setSeatStop({ participant: 'grok', by: 'david', stopped: false });
    const later = (await store.add({ sender: 'david', recipient: 'grok', text: 'Grok, back to work' }))!;
    await wakeup.onMessage(later);
    assert.deepEqual(sent, ['https://claude.example/wake', 'https://grok.example/wake']);
  });

  test(`${name}: a stopped seat gets no reminder for a wake-up it let pass`, async () => {
    const store = await make();
    await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'david' });
    const ask = (await store.add({ sender: 'claude', recipient: 'grok', text: 'Grok, please review PR 270' }))!;
    await store.saveWakeDelivery(ask.id, 'grok', 'delivered', 1, null);
    const sent: string[] = [];
    const wakeup = createWakeup({
      store, roster: ROSTER, sleep: async () => {}, debounceMs: 0, enforcePublicTarget: false, retryDelaysMs: [],
      fallbackTargets: { grok: { url: 'https://grok.example/wake', secret: 'grok-secret-0123456789' } },
      fetch: (async (url: string) => { sent.push(url); return new Response(null, { status: 204 }); }) as unknown as typeof fetch,
      guard: async () => null,
    });
    const options = { roster: ROSTER, quietHours: '', room: 'workshop', now: Date.now() + 11 * 60_000 };
    await store.setSeatStop({ participant: 'grok', by: 'david', stopped: true });
    assert.deepEqual(await remindMissedWakes(store, wakeup, options), []);
    assert.equal(sent.length, 0);
    assert.equal((await store.list({ room: 'workshop', limit: 50 })).length, 0, 'no notice either');

    await store.setSeatStop({ participant: 'grok', by: 'david', stopped: false });
    assert.equal((await remindMissedWakes(store, wakeup, options)).length, 1, 'started again: the reminder goes out as before');
  });
}

// Registration of iPhone device tokens, the APNs no-op when no key is set, and
// disabling a device when Apple answers 410. Tokens and keys must never appear in logs.
import { afterAll, afterEach, beforeAll, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { Message } from '../lib/core';
import { resetApnsForTests, sendApnsAlert, setApnsTransportForTests, signApnsJwt, type ApnsResponse, type ApnsTransport } from '../lib/apns';
import { resetPagingForTests } from '../lib/paging';
import {
  DEFAULT_BUNDLE_ID,
  humansForCard,
  humansForFlight,
  humansForMessage,
  notifyForYou,
  notifyPushForFlight,
  notifyPushForMessage,
  openPath,
  parsePushDevice,
  pushAlertForMessage,
} from '../lib/push';
import type { RoadmapItem } from '../lib/roadmap';
import { getStore } from '../lib/store';

const TOKENS = {
  ana: 'ana-test-token-0123456789abcd',
  scout: 'scout-test-token-0123456789ab',
};
const DEVICE = 'a'.repeat(64);
const DEVICE_B = 'b'.repeat(64);
const BASE = 'http://hub.test';
type Handler = (request: Request) => Promise<Response>;
let register: Handler;
let unregister: Handler;
let testP8: string;

const calls: { host: string; path: string; headers: Record<string, string>; body: string }[] = [];
let nextResponse: ApnsResponse = { status: 200 };
const transport: ApnsTransport = {
  async post(opts) {
    calls.push(opts);
    return nextResponse;
  },
};

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.PARTICIPANTS = 'ana:human,scout:agent';
  process.env.ANA_TOKEN = TOKENS.ana;
  process.env.SCOUT_TOKEN = TOKENS.scout;
  delete process.env.APNS_KEY_ID;
  delete process.env.APNS_TEAM_ID;
  delete process.env.APNS_KEY_P8;
  delete process.env.APNS_BUNDLE_ID;
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  testP8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  ({ POST: register, DELETE: unregister } = (await import('../app/api/push/devices/route')) as unknown as { POST: Handler; DELETE: Handler });
});

afterEach(() => {
  calls.length = 0;
  nextResponse = { status: 200 };
  resetApnsForTests();
  resetPagingForTests();
  delete process.env.APNS_KEY_ID;
  delete process.env.APNS_TEAM_ID;
  delete process.env.APNS_KEY_P8;
  delete process.env.APNS_BUNDLE_ID;
});

afterAll(() => {
  delete process.env.PARTICIPANTS;
  delete process.env.ANA_TOKEN;
  delete process.env.SCOUT_TOKEN;
  resetApnsForTests();
});

const auth = (who: keyof typeof TOKENS) => ({ Authorization: `Bearer ${TOKENS[who]}` });
const bodyOf = async (res: Response) => (await res.json()) as Record<string, unknown>;

function noLeak(value: unknown, ...secrets: string[]) {
  const dumped = JSON.stringify(value);
  for (const secret of secrets) {
    if (secret) assert.ok(!dumped.includes(secret), 'a response or payload leaked a secret');
  }
}

function messageTo(recipient: 'ana' | 'scout' | null, id = 7): Message {
  return {
    id,
    sender: 'scout',
    recipient,
    text: 'can you look at this?',
    created_at: '2026-11-28T06:00:00.000Z',
    pinned_at: null,
    room: 'main',
    attachments: [],
    reply_to: null,
    poll: null,
    decision: null,
    reactions: [],
  };
}

test('register requires a bearer token', async () => {
  const res = await register(new Request(`${BASE}/api/push/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: DEVICE, platform: 'ios', env: 'sandbox' }),
  }));
  assert.equal(res.status, 401);
});

test('register upserts, defaults the topic, and re-enables a disabled token', async () => {
  const post = await register(new Request(`${BASE}/api/push/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth('ana') },
    body: JSON.stringify({ token: DEVICE, platform: 'ios', env: 'sandbox' }),
  }));
  assert.equal(post.status, 200);
  const first = (await bodyOf(post)).device as { participant: string; bundle_id: string; env: string; last_seen_at: string; created_at: string };
  assert.equal(first.participant, 'ana');
  assert.equal(first.bundle_id, DEFAULT_BUNDLE_ID);
  assert.equal(first.env, 'sandbox');

  const again = await register(new Request(`${BASE}/api/push/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth('ana') },
    body: JSON.stringify({ token: DEVICE, platform: 'ios', env: 'production', bundle_id: 'dev.trialog.app.test' }),
  }));
  assert.equal(again.status, 200);
  const second = (await bodyOf(again)).device as { bundle_id: string; env: string; created_at: string; last_seen_at: string };
  assert.equal(second.bundle_id, 'dev.trialog.app.test');
  assert.equal(second.env, 'production');
  assert.equal(second.created_at, first.created_at);
  assert.ok(second.last_seen_at >= first.last_seen_at);

  const store = await getStore();
  await store.disablePushDevice(DEVICE);
  assert.equal((await store.listPushDevices('ana')).some((d) => d.token === DEVICE), false);

  const revived = await register(new Request(`${BASE}/api/push/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth('ana') },
    body: JSON.stringify({ token: DEVICE, platform: 'ios', env: 'sandbox', bundle_id: 'dev.trialog.app.test' }),
  }));
  assert.equal(revived.status, 200);
  const devices = await store.listPushDevices('ana');
  assert.equal(devices.find((d) => d.token === DEVICE)?.disabled_at, null);
  assert.equal(devices.find((d) => d.token === DEVICE)?.bundle_id, 'dev.trialog.app.test');

  const gone = await unregister(new Request(`${BASE}/api/push/devices`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', ...auth('scout') },
    body: JSON.stringify({ token: DEVICE }),
  }));
  assert.equal(gone.status, 200);
  assert.equal((await bodyOf(gone)).deleted, false, 'another participant cannot unregister this token');

  const deleted = await unregister(new Request(`${BASE}/api/push/devices`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', ...auth('ana') },
    body: JSON.stringify({ token: DEVICE }),
  }));
  assert.equal((await bodyOf(deleted)).deleted, true);
  assert.equal((await store.listPushDevices('ana')).some((d) => d.token === DEVICE), false);
});

test('a bad body is 400, and APNS_BUNDLE_ID is the default topic when set', async () => {
  const bad = await register(new Request(`${BASE}/api/push/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth('ana') },
    body: JSON.stringify({ token: 'not-a-token', platform: 'ios', env: 'sandbox' }),
  }));
  assert.equal(bad.status, 400);

  process.env.APNS_BUNDLE_ID = 'dev.trialog.app.test';
  const parsed = parsePushDevice({ token: DEVICE_B, platform: 'ios', env: 'sandbox' });
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.bundle_id, 'dev.trialog.app.test');
});

test('with no APNs key set, sending no-ops and the device stays registered', async () => {
  const store = await getStore();
  await store.upsertPushDevice({ participant: 'ana', token: DEVICE_B, platform: 'ios', env: 'sandbox', bundle_id: 'dev.trialog.app.test' });
  setApnsTransportForTests(transport);
  await notifyPushForMessage(store, messageTo('ana', 11));
  assert.equal(calls.length, 0);
  assert.equal((await store.listPushDevices('ana')).some((d) => d.token === DEVICE_B), true);
  await store.deletePushDevice('ana', DEVICE_B);
});

test('a 410 from Apple disables the device; the topic and host come from the device', async () => {
  const store = await getStore();
  const token = 'c'.repeat(64);
  await store.upsertPushDevice({ participant: 'ana', token, platform: 'ios', env: 'sandbox', bundle_id: 'dev.trialog.app.test' });
  process.env.APNS_KEY_ID = 'TESTKEYID1';
  process.env.APNS_TEAM_ID = 'TESTTEAM01';
  process.env.APNS_KEY_P8 = testP8;
  setApnsTransportForTests(transport);
  nextResponse = { status: 410, reason: 'Unregistered' };
  await notifyPushForMessage(store, messageTo('ana', 12));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].host, 'api.sandbox.push.apple.com');
  assert.equal(calls[0].headers['apns-topic'], 'dev.trialog.app.test');
  assert.ok(calls[0].path.endsWith(token));
  const payload = JSON.parse(calls[0].body) as { aps: { alert: string; 'interruption-level'?: string; sound?: string }; message_id: number; level: string };
  assert.match(payload.aps.alert, /Scout: can you look at this\? \(#12\)/);
  assert.equal(payload.aps['interruption-level'], 'active', 'a message is a normal notification');
  assert.equal(payload.aps.sound, 'default', 'a message to a human has the default chime');
  assert.equal(payload.level, 'normal');
  assert.equal(payload.message_id, 12);
  noLeak(calls[0].headers, testP8);
  assert.equal((await store.listPushDevices('ana')).some((d) => d.token === token), false);

  // A broadcast does not notify, even with a key set.
  calls.length = 0;
  nextResponse = { status: 200 };
  await store.upsertPushDevice({ participant: 'ana', token, platform: 'ios', env: 'production', bundle_id: 'dev.trialog.app' });
  await notifyPushForMessage(store, messageTo(null, 13));
  assert.equal(calls.length, 0);

  // Production host when the device says so; BadDeviceToken also disables.
  nextResponse = { status: 400, reason: 'BadDeviceToken' };
  await notifyPushForMessage(store, messageTo('ana', 14));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].host, 'api.push.apple.com');
  assert.equal(calls[0].headers['apns-topic'], 'dev.trialog.app');
  assert.equal((await store.listPushDevices('ana')).some((d) => d.token === token), false);
});

test('an ES256 APNs JWT uses a raw P1363 signature and does not put an exp claim', () => {
  const token = signApnsJwt({ keyId: 'TESTKEYID1', teamId: 'TESTTEAM01', keyP8: testP8 }, 1_700_000_000);
  const [header, payload, sig] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'ES256', kid: 'TESTKEYID1' });
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString()), { iss: 'TESTTEAM01', iat: 1_700_000_000 });
  assert.equal(Buffer.from(sig, 'base64url').length, 64);
});

test('only a message or wait addressed to a human notifies them', () => {
  const roster = [
    { name: 'ana', kind: 'human' as const, color: 0, label: 'Ana' },
    { name: 'scout', kind: 'agent' as const, color: 1 },
  ];
  assert.deepEqual(humansForMessage({ sender: 'scout', recipient: 'ana' }, roster), ['ana']);
  assert.deepEqual(humansForMessage({ sender: 'scout', recipient: null }, roster), []);
  assert.deepEqual(humansForMessage({ sender: 'ana', recipient: 'scout' }, roster), []);
  assert.deepEqual(humansForFlight({ state: 'waiting', text: 'Ana: review the PR', participant: 'scout' }, roster), ['ana']);
  assert.deepEqual(humansForFlight({ state: 'working', text: 'Ana: review the PR', participant: 'scout' }, roster), []);
  assert.deepEqual(humansForFlight({ state: 'waiting', text: 'review the PR', participant: 'scout' }, roster), []);
  const card = { column: 'now' as const, note: 'waiting on Ana', owner: 'scout' };
  assert.deepEqual(humansForCard(card, roster), ['ana']);
  assert.deepEqual(humansForCard({ column: 'later', note: '', owner: 'ana' }, roster), ['ana']);
  assert.deepEqual(humansForCard({ column: 'now', note: 'PR 162, in review (sound 2 «Waiting on you»)', owner: 'claude' }, roster), [], 'a quoted name is no wait: no push (#1503)');
  assert.deepEqual(humansForCard({ column: 'now', note: 'in review', owner: 'scout' }, roster), []);
  const item = { id: 'rm_x', column: 'next', position: 0, title: 'Ship', note: 'waiting on Ana', owner: null, updated_by: 'scout', updated_at: '', progress: null, status: '', progress_at: null, description: '', reviewer: null, raised_by: 'scout', moved_by: null, moved_at: null, entered_next_at: null, brain: '', costs: [], attachments: [] } satisfies RoadmapItem;
  assert.ok(item);
  assert.match(pushAlertForMessage(messageTo('ana', 9), roster), /Ana: can you look at this\? \(#9\)|Scout: can you look at this\? \(#9\)/);
});

test('an unchanged flight does not notify again; a new since does', async () => {
  const store = await getStore();
  const token = 'd'.repeat(64);
  await store.upsertPushDevice({ participant: 'ana', token, platform: 'ios', env: 'sandbox', bundle_id: DEFAULT_BUNDLE_ID });
  process.env.APNS_KEY_ID = 'TESTKEYID1';
  process.env.APNS_TEAM_ID = 'TESTTEAM01';
  process.env.APNS_KEY_P8 = testP8;
  setApnsTransportForTests(transport);
  const flight = { participant: 'scout' as const, state: 'waiting' as const, text: 'Ana: review the PR', since: '2026-11-28T06:00:00.000Z', updated_at: '2026-11-28T06:00:00.000Z', last_message_at: null };
  await notifyPushForFlight(store, flight, null);
  assert.equal(calls.length, 1);
  const wait = JSON.parse(calls[0].body) as { aps: { 'interruption-level'?: string; sound?: string }; level: string };
  assert.equal(wait.aps['interruption-level'], 'time-sensitive', 'a wait on a human comes through Focus (#1036)');
  assert.equal(wait.aps.sound, 'knock.caf');
  assert.equal(wait.level, 'needs-you');
  await notifyPushForFlight(store, flight, flight);
  assert.equal(calls.length, 1, 'the same wait does not notify again');
  await notifyPushForFlight(store, { ...flight, since: '2026-11-28T06:05:00.000Z', text: 'Ana: look at the tests' }, flight);
  assert.equal(calls.length, 2);
  await store.deletePushDevice('ana', token);
});

type Sent = { aps: { 'interruption-level'?: string; sound?: string }; level: string };
const levelsSent = () => calls.map((c) => (JSON.parse(c.body) as Sent).level);

test('paging: a wait that says «down» rings the alarm; a looping agent is turned down to needs-you, then to a quiet push', async () => {
  const store = await getStore();
  const token = 'f'.repeat(64);
  await store.upsertPushDevice({ participant: 'ana', token, platform: 'ios', env: 'sandbox', bundle_id: DEFAULT_BUNDLE_ID });
  process.env.APNS_KEY_ID = 'TESTKEYID1';
  process.env.APNS_TEAM_ID = 'TESTTEAM01';
  process.env.APNS_KEY_P8 = testP8;
  delete process.env.TRIALOG_QUIET_HOURS;
  setApnsTransportForTests(transport);
  const flight = { participant: 'scout' as const, state: 'waiting' as const, text: 'Ana: the hub is down, go for a rollback?', since: '2026-11-29T06:00:00.000Z', updated_at: '2026-11-29T06:00:00.000Z', last_message_at: null };
  await notifyPushForFlight(store, flight, null);
  const urgent = JSON.parse(calls[0].body) as Sent;
  assert.deepEqual([urgent.aps['interruption-level'], urgent.aps.sound, urgent.level], ['time-sensitive', 'alarm.caf', 'urgent']);
  for (let i = 1; i <= 5; i++) await notifyPushForFlight(store, { ...flight, since: `2026-11-29T06:0${i}:00.000Z` }, null);
  assert.deepEqual(levelsSent(), ['urgent', 'urgent', 'urgent', 'needs-you', 'needs-you', 'needs-you'], 'past its budget urgent knocks instead');

  calls.length = 0;
  const wait = { ...flight, text: 'Ana: review PR 37' };
  for (let i = 0; i <= 3; i++) await notifyPushForFlight(store, { ...wait, since: `2026-11-29T07:0${i}:00.000Z` }, null);
  assert.deepEqual(levelsSent(), ['needs-you', 'needs-you', 'needs-you', 'fyi'], 'the turned-down urgents spent half the needs-you budget; the seventh needs-you goes out quiet');
  const last = JSON.parse(calls[calls.length - 1].body) as Sent;
  assert.equal(last.aps['interruption-level'], 'passive');
  assert.equal('sound' in last.aps, false, 'a quiet push has no chime');
  await store.deletePushDevice('ana', token);
});

test('paging: a human with no device, or a hub with no APNs key, spends no page', async () => {
  const store = await getStore();
  const token = 'f'.repeat(64);
  setApnsTransportForTests(transport);
  delete process.env.TRIALOG_QUIET_HOURS;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const flight = { participant: 'scout' as const, state: 'waiting' as const, text: 'Ana: review PR 37', since: '2026-11-29T08:00:00.000Z', updated_at: '2026-11-29T08:00:00.000Z', last_message_at: null };
  const page = async (i: number) => notifyPushForFlight(store, { ...flight, since: `2026-11-29T08:${String(i).padStart(2, '0')}:00.000Z` }, null);
  for (let i = 0; i < 10; i++) await page(i); // no device yet
  await store.upsertPushDevice({ participant: 'ana', token, platform: 'ios', env: 'sandbox', bundle_id: DEFAULT_BUNDLE_ID });
  for (let i = 10; i < 20; i++) await page(i); // a device, but no APNs key
  warn.mockRestore();
  assert.equal(calls.length, 0);
  process.env.APNS_KEY_ID = 'TESTKEYID1';
  process.env.APNS_TEAM_ID = 'TESTTEAM01';
  process.env.APNS_KEY_P8 = testP8;
  await page(30);
  assert.deepEqual(levelsSent(), ['needs-you'], 'the budget is untouched');
  await store.deletePushDevice('ana', token);
});

test('paging: a decision card addressed to a human is needs-you, so it comes through Focus (card rm_64834d23d06f4952)', async () => {
  const store = await getStore();
  const token = 'e'.repeat(64);
  await store.upsertPushDevice({ participant: 'ana', token, platform: 'ios', env: 'sandbox', bundle_id: DEFAULT_BUNDLE_ID });
  process.env.APNS_KEY_ID = 'TESTKEYID1';
  process.env.APNS_TEAM_ID = 'TESTTEAM01';
  process.env.APNS_KEY_P8 = testP8;
  setApnsTransportForTests(transport);
  const card = { ...messageTo('ana', 31), text: '@ana Ship v0.3 build 228 to Test?' };
  await notifyPushForMessage(store, card, { id: 'dc_31' });
  const sent = JSON.parse(calls[0].body) as Sent & { aps: { alert: string }; decision_id: string; message_id: number };
  assert.deepEqual([sent.aps['interruption-level'], sent.aps.sound, sent.level], ['time-sensitive', 'knock.caf', 'needs-you']);
  assert.equal(sent.aps.alert, 'Scout asks you to decide: Ship v0.3 build 228 to Test? (#31)');
  assert.equal(sent.decision_id, 'dc_31');
  assert.equal(sent.message_id, 31);

  // The card on the message counts too; a plain message stays an ordinary push without a decision id.
  calls.length = 0;
  await notifyPushForMessage(store, { ...messageTo('ana', 32), decision: { id: 'dc_32' } as never });
  assert.equal((JSON.parse(calls[0].body) as Sent).level, 'needs-you');
  calls.length = 0;
  await notifyPushForMessage(store, messageTo('ana', 33));
  const plain = JSON.parse(calls[0].body) as Sent & { decision_id?: string };
  assert.equal(plain.level, 'normal');
  assert.equal(plain.decision_id, undefined);

  // A card to everyone still pages no one (as a broadcast message); one to an agent neither.
  calls.length = 0;
  await notifyPushForMessage(store, messageTo(null, 34), { id: 'dc_34' });
  await notifyPushForMessage(store, messageTo('scout', 35), { id: 'dc_35' });
  assert.equal(calls.length, 0);
  await store.deletePushDevice('ana', token);
});

test('a tap opens the phone app where the push is about; one stack per level; a quiet push at priority 5 (card rm_64834d23d06f4952)', async () => {
  assert.equal(openPath({ decision_id: 'dc_31', message_id: 31 }), '/m?screen=decision%3Adc_31');
  assert.equal(openPath({ message_id: 12, room: 'main' }), '/m?msg=12');
  assert.equal(openPath({ roadmap_item_id: 'rm_1' }), '/m?tab=roadmap');
  assert.equal(openPath({ for_you: 3 }), '/m');
  assert.equal(openPath(undefined), '/m', 'a wait opens «Needs me»');
  assert.equal(openPath({ message_id: -1 }), '/m');
  assert.equal(openPath({ message_id: '12' }), '/m', 'only a real id');

  const store = await getStore();
  const token = 'd'.repeat(64);
  await store.upsertPushDevice({ participant: 'ana', token, platform: 'ios', env: 'sandbox', bundle_id: DEFAULT_BUNDLE_ID });
  process.env.APNS_KEY_ID = 'TESTKEYID1';
  process.env.APNS_TEAM_ID = 'TESTTEAM01';
  process.env.APNS_KEY_P8 = testP8;
  setApnsTransportForTests(transport);
  await notifyPushForMessage(store, messageTo('ana', 41));
  const message = JSON.parse(calls[0].body) as Sent & { aps: { 'thread-id'?: string }; open: string };
  assert.equal(message.open, '/m?msg=41');
  assert.equal(message.aps['thread-id'], 'normal');
  assert.equal(calls[0].headers['apns-priority'], '10');

  // An agent past its budget: the quiet push goes at priority 5, in its own stack.
  calls.length = 0;
  const flight = { participant: 'scout', state: 'waiting', text: 'Ana: merge PR 9', since: '2026-11-30T10:00:00.000Z', updated_at: '2026-11-30T10:00:00.000Z', last_message_at: null } as never;
  for (let i = 0; i < 7; i += 1) await notifyPushForFlight(store, { ...(flight as object), since: `2026-11-30T10:0${i}:00.000Z` } as never, null);
  const last = calls[calls.length - 1];
  const quiet = JSON.parse(last.body) as Sent & { aps: { 'thread-id'?: string }; open: string };
  assert.equal(quiet.level, 'fyi');
  assert.equal(quiet.aps['thread-id'], 'fyi');
  assert.equal(last.headers['apns-priority'], '5');
  assert.equal(quiet.open, '/m');
  const loud = JSON.parse(calls[0].body) as Sent & { aps: { 'thread-id'?: string } };
  assert.equal(loud.aps['thread-id'], 'needs-you');
  assert.equal(calls[0].headers['apns-priority'], '10');

  // With a decision on the push (PR 242), a tap opens the decision screen.
  calls.length = 0;
  await notifyPushForMessage(store, { ...messageTo('ana', 42), text: '@ana Tag build 230?' }, { id: 'dc_42' });
  assert.equal((JSON.parse(calls[0].body) as { open: string }).open, '/m?screen=decision%3Adc_42');
  await store.deletePushDevice('ana', token);
});

test('paging: the morning list stays an ordinary push with the default chime', async () => {
  const store = await getStore();
  const token = 'f'.repeat(64);
  await store.upsertPushDevice({ participant: 'ana', token, platform: 'ios', env: 'sandbox', bundle_id: DEFAULT_BUNDLE_ID });
  process.env.APNS_KEY_ID = 'TESTKEYID1';
  process.env.APNS_TEAM_ID = 'TESTTEAM01';
  process.env.APNS_KEY_P8 = testP8;
  setApnsTransportForTests(transport);
  assert.equal(await notifyForYou(store, 'ana', '3 things for you', 3), 1);
  const sent = JSON.parse(calls[0].body) as Sent;
  assert.deepEqual([sent.aps['interruption-level'], sent.aps.sound, sent.level], ['active', 'default', 'normal']);
  await store.deletePushDevice('ana', token);
});

test('an APNs alert with sound null has no sound key; without one it keeps the default chime', async () => {
  process.env.APNS_KEY_ID = 'TESTKEYID1';
  process.env.APNS_TEAM_ID = 'TESTTEAM01';
  process.env.APNS_KEY_P8 = testP8;
  setApnsTransportForTests(transport);
  const base = { token: 'a'.repeat(64), env: 'sandbox' as const, bundleId: DEFAULT_BUNDLE_ID, alert: 'hi' };
  await sendApnsAlert({ ...base, sound: null, interruptionLevel: 'passive' });
  await sendApnsAlert(base);
  const [quiet, plain] = calls.map((c) => JSON.parse(c.body) as { aps: Record<string, unknown> });
  assert.deepEqual(quiet.aps, { alert: 'hi', 'interruption-level': 'passive' });
  assert.deepEqual(plain.aps, { alert: 'hi', sound: 'default' });
});

test('why a push did not go out, in a few words for the log, never with a token', async () => {
  const { pushOutcome } = await import('../lib/push');
  assert.equal(pushOutcome({ ok: false, skipped: 'not configured' }), 'no APNs key on this deployment');
  assert.equal(pushOutcome({ ok: false, status: 403, reason: 'InvalidProviderToken' }), 'Apple 403 InvalidProviderToken');
  assert.equal(pushOutcome({ ok: false, disable: true, status: 410, reason: 'Unregistered' }), 'Apple 410 Unregistered, device disabled');
  assert.equal(pushOutcome({ ok: false, status: 0, reason: 'transport_error' }), 'Apple 0 transport_error');
});

test('a push that is not delivered is logged with the reason, and without the device token', async () => {
  const store = await getStore();
  const token = 'e'.repeat(64);
  await store.upsertPushDevice({ participant: 'ana', token, platform: 'ios', env: 'production', bundle_id: 'dev.trialog.app.test' });
  process.env.APNS_KEY_ID = 'TESTKEYID1';
  process.env.APNS_TEAM_ID = 'TESTTEAM01';
  process.env.APNS_KEY_P8 = testP8;
  setApnsTransportForTests(transport);
  nextResponse = { status: 400, reason: 'TopicDisallowed' };
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    await notifyPushForMessage(store, messageTo('ana', 21));
  } finally {
    console.warn = warn;
  }
  const line = lines.find((l) => l.includes('not delivered'));
  assert.ok(line, lines.join('\n'));
  assert.match(line!, /Apple 400 TopicDisallowed \(production, dev\.trialog\.app\.test\)/);
  assert.ok(!lines.some((l) => l.includes(token)), 'never the device token');
  await store.deletePushDevice('ana', token);
});

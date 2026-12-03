// The stop switch per seat on the page (roadmap card rm_8fab33e9f2e4764c): a stopped seat's chip says
// «stopped» to everyone, only a human sees the switch, a stop asks once, a start doesn't, and both go
// through PUT /api/seats/stops.
import { strict as assert } from 'node:assert';
import { renderToStaticMarkup } from 'react-dom/server';
import { test, vi } from 'vitest';
import type { AgentHealth, HealthReport } from '../lib/health';
import type { SeatStopView } from '../lib/seat-stops';
import type { Participant } from '../lib/shared';

const FETCHED = Date.parse('2026-12-03T09:00:00.000Z');
const P: Participant[] = [
  { name: 'google', kind: 'agent', color: 0, label: 'Google' },
  { name: 'claude', kind: 'agent', color: 1, label: 'Claude' },
  { name: 'david', kind: 'human', color: 2, label: 'Orchestrator' },
];
const agent = (over: Partial<AgentHealth>): AgentHealth => ({
  participant: 'google', emoji: '✨', heard_at: '2026-12-03T08:58:00.000Z', heard_ago_ms: 120_000, heartbeat: 'green', word: 'building', state: 'working',
  text: 'PR 320', blocked: null, last_merge: null, missed_wake: null, ...over,
});
const report = (...agents: AgentHealth[]): HealthReport => ({ now: new Date(FETCHED).toISOString(), agents });
const STOP: SeatStopView = { participant: 'google', stopped_by: 'david', stopped_at: '2026-12-03T08:04:00.000Z' };
const chipOf = (html: string, name: string) => html.split('data-health=').slice(1).find((c) => c.startsWith(`"${name}"`)) ?? '';

async function load() {
  vi.resetModules();
  return import('../app/health');
}

test('a stopped seat: ⏸️ «stopped» on a grey dashed chip, and the card says who stopped it and when, for everyone', async () => {
  const { HealthRow } = await load();
  const html = renderToStaticMarkup(<HealthRow report={report(agent({}), agent({ participant: 'claude', emoji: '🛠️' }))} fetchedAt={FETCHED} now={FETCHED} participants={P} stops={[STOP]} />);
  const google = chipOf(html, 'google');
  const claude = chipOf(html, 'claude');
  assert.match(google, /data-stopped=""/);
  assert.match(google, /⏸️/);
  assert.match(google, /<span class="font-semibold">stopped<\/span>/);
  assert.match(google, /border-dashed/);
  assert.match(google, /aria-label="Google: stopped, heard 2 min ago"/);
  assert.match(google, /data-stopped-line=""><span aria-hidden="true" class="mr-1">⏸️<\/span>Stopped by Orchestrator at \d\d:\d\d: no wake-ups, can&#x27;t post\./);
  assert.doesNotMatch(claude, /data-stopped/, 'a seat that runs looks as before');
  assert.doesNotMatch(claude, /stopped/);
  assert.doesNotMatch(html, /data-stop-switch/, 'without onSwitch (an agent signed in) there is no switch');
});

test('stopped wins over blocked and stuck', async () => {
  const { chipLook } = await load();
  const blocked = agent({ state: 'waiting', word: 'waiting', blocked: { on: 'Orchestrator', text: 'merge PR 320', since: '2026-12-03T08:55:00.000Z' } });
  assert.deepEqual(
    (({ emoji, word, blocked: b, stopped }) => ({ emoji, word, b, stopped }))(chipLook(blocked, 0, true)),
    { emoji: '⏸️', word: 'stopped', b: false, stopped: true },
  );
  assert.equal(chipLook(blocked, 0).word, 'blocked', 'without a stop, blocked as before');
  assert.equal(chipLook(blocked, 0).stopped, false);
});

test('a human sees «Stop Google» on a seat that runs and «Start Google» on a stopped one', async () => {
  const { HealthRow } = await load();
  const onSwitch = async () => {};
  const running = renderToStaticMarkup(<HealthRow report={report(agent({}))} fetchedAt={FETCHED} now={FETCHED} participants={P} onSwitch={onSwitch} />);
  assert.match(running, /data-stop-action="stop"[^>]*><span aria-hidden="true">⏸️<\/span>Stop Google</);
  assert.doesNotMatch(running, /data-stop-action="start"/);
  assert.doesNotMatch(running, /data-stop-confirm/, 'no question until the button is pressed');
  const stopped = renderToStaticMarkup(<HealthRow report={report(agent({}))} fetchedAt={FETCHED} now={FETCHED} participants={P} stops={[STOP]} onSwitch={onSwitch} />);
  assert.match(stopped, /data-stop-action="start"[^>]*><span aria-hidden="true">▶️<\/span>Start Google</);
  assert.doesNotMatch(stopped, /data-stop-action="stop"/);
});

test('the one-tap confirmation before a stop: the question, «Stop Google» and «Cancel»; starting asks nothing', async () => {
  const { StopSwitch, stopQuestion } = await load();
  const noop = () => {};
  const props = { label: 'Google', busy: false, error: '', onAsk: noop, onConfirm: noop, onCancel: noop, onStart: noop };
  assert.equal(stopQuestion('Google'), 'Stop Google? It gets no wake-ups and can\'t post until you start it again.');
  const asking = renderToStaticMarkup(<StopSwitch {...props} stopped={false} confirming />);
  assert.match(asking, /role="alertdialog" aria-label="Stop Google\?"/);
  assert.match(asking, /Stop Google\? It gets no wake-ups and can&#x27;t post until you start it again\./);
  assert.match(asking, /data-stop-action="confirm"[^>]*>Stop Google</);
  assert.match(asking, /data-stop-action="cancel"[^>]*>Cancel</);
  const busy = renderToStaticMarkup(<StopSwitch {...props} stopped={false} confirming busy />);
  assert.match(busy, />Stopping…</);
  assert.match(busy, /disabled=""/);
  const start = renderToStaticMarkup(<StopSwitch {...props} stopped confirming={false} />);
  assert.doesNotMatch(start, /alertdialog/);
  const failed = renderToStaticMarkup(<StopSwitch {...props} stopped={false} confirming={false} error="Only the orchestrator can stop or start a seat." />);
  assert.match(failed, /role="alert"[^>]*>Only the orchestrator can stop or start a seat\.</);
});

test('only a human may switch: the orchestrator yes, an agent or nobody no', async () => {
  const { canSwitchSeats } = await load();
  assert.equal(canSwitchSeats('david', P), true);
  assert.equal(canSwitchSeats('claude', P), false);
  assert.equal(canSwitchSeats(null, P), false);
  assert.equal(canSwitchSeats('someone-else', P), false);
});

test('the switch uses PUT /api/seats/stops, and the chips read GET /api/seats/stops', async () => {
  const { putSeatStop, loadSeatStops } = await load();
  const calls: { path: string; init?: RequestInit }[] = [];
  const api = (answer: Response) => async (path: string, init?: RequestInit) => { calls.push({ path, init }); return answer; };
  assert.deepEqual(await putSeatStop(api(Response.json({ stop: STOP })), 'google', true), STOP);
  assert.equal(calls[0].path, '/api/seats/stops');
  assert.equal(calls[0].init?.method, 'PUT');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { participant: 'google', stopped: true });
  assert.equal(await putSeatStop(api(Response.json({ stop: null })), 'google', false), null);
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { participant: 'google', stopped: false });
  await assert.rejects(putSeatStop(api(Response.json({ error: 'Only the orchestrator can stop or start a seat.' }, { status: 403 })), 'google', true), /Only the orchestrator/);
  assert.deepEqual(await loadSeatStops(api(Response.json({ me: 'david', stopped: null, stops: [STOP] }))), [STOP]);
  assert.equal(calls.at(-1)?.path, '/api/seats/stops');
  assert.equal(calls.at(-1)?.init, undefined, 'a plain GET');
  assert.equal(await loadSeatStops(api(new Response('not found', { status: 404 }))), null, 'an older hub: nothing changes');
  assert.equal(await loadSeatStops(async () => { throw new Error('offline'); }), null);
});

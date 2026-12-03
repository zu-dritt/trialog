// A missed wake-up: delivered, then ten minutes with no read past it and no word from the agent.
// The rule, the health report, the desktop chip and the phone.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { missedWakeOf, MISSED_WAKE_MINUTES } from '../lib/missed-wake';
import { healthReport, isStuck, type AgentHealth } from '../lib/health';
const activity_src = () => readFileSync(new URL('../app/m/activity.tsx', import.meta.url), 'utf8');
import { HealthRow, chipLook, missedWakeLine } from '../app/health';
import { agentChip } from '../app/m/needs-me';
import type { Participant, ReadPosition } from '../lib/shared';
import type { WakeDelivery } from '../lib/store';

const T0 = Date.parse('2026-11-30T09:04:24.000Z');
const MIN = 60_000;
const wake = (message_id: number, at: number, status: WakeDelivery['status'] = 'delivered', participant = 'grok'): WakeDelivery => ({ message_id, participant, status, attempts: 1, error: null, updated_at: new Date(at).toISOString() });
const messages = [{ id: 2278, room: 'main' }, { id: 2283, room: 'workshop' }, { id: 2290, room: 'main' }];
const read = (room: string, up_to: number, participant = 'grok'): ReadPosition => ({ participant, room, up_to, updated_at: new Date(T0).toISOString() });
const missed = (over: Partial<Parameters<typeof missedWakeOf>[0]> = {}) => missedWakeOf({ agent: 'grok', wakes: [wake(2278, T0)], messages, reads: [], heardAt: new Date(T0 - 5 * MIN).toISOString(), now: T0 + 11 * MIN, ...over });

test('delivered, ten minutes, no read past it, no word since: missed', () => {
  assert.deepEqual(missed(), { message_id: 2278, room: 'main', woken_at: new Date(T0).toISOString() });
  assert.equal(MISSED_WAKE_MINUTES, 10);
});

test('not missed: too soon, read past it, a word since, not delivered, someone else, or long ago', () => {
  assert.equal(missed({ now: T0 + 9 * MIN }), null, 'under ten minutes');
  assert.equal(missed({ reads: [read('main', 2278)] }), null, 'read up to it');
  assert.equal(missed({ heardAt: new Date(T0 + MIN).toISOString() }), null, 'said something since');
  assert.equal(missed({ wakes: [wake(2278, T0, 'failed')] }), null, 'a failed delivery is the hub\'s problem, shown elsewhere');
  assert.equal(missed({ wakes: [wake(2278, T0, 'delivered', 'claude')] }), null, 'another agent\'s wake-up');
  assert.equal(missed({ now: T0 + 7 * 60 * MIN }), null, 'older than six hours');
  assert.equal(missed({ heardAt: null }) !== null, true, 'never heard from: still missed');
});

test('read positions count per room; the oldest missed wake-up is the one shown', () => {
  const wakes = [wake(2283, T0 + 7 * MIN), wake(2278, T0)];
  assert.equal(missed({ wakes, reads: [read('workshop', 9999)] })?.message_id, 2278, 'reading Workshop says nothing about main');
  assert.equal(missed({ wakes, now: T0 + 20 * MIN })?.message_id, 2278, 'oldest first');
  assert.equal(missed({ wakes, reads: [read('main', 2280)], now: T0 + 20 * MIN })?.message_id, 2283);
});

const roster: Participant[] = [
  { name: 'grok', kind: 'agent', color: 0, label: 'Grok' },
  { name: 'claude', kind: 'agent', color: 1, label: 'Claude' },
  { name: 'david', kind: 'human', color: 2, label: 'Orchestrator' },
];

test('the health report carries missed_wake per agent, from the agent\'s own last word', () => {
  const flights = [{ participant: 'grok', state: 'working' as const, text: 'reviewing PR 227', since: new Date(T0 - 30 * MIN).toISOString(), updated_at: new Date(T0 - 30 * MIN).toISOString(), last_message_at: new Date(T0 - 20 * MIN).toISOString() }];
  const r = healthReport({ roster, flights: flights as never, statuses: [], merges: [], repo: null, now: T0 + 11 * MIN, wakes: [wake(2278, T0), wake(2278, T0, 'delivered', 'claude')], messages, reads: [read('main', 2290, 'claude')] });
  const by = Object.fromEntries(r.agents.map((a) => [a.participant, a.missed_wake?.message_id ?? null]));
  assert.deepEqual(by, { grok: 2278, claude: null });
  assert.equal(healthReport({ roster, flights: [], statuses: [], merges: [], repo: null, now: T0 }).agents[0].missed_wake, null, 'nothing given: none');
});

const agent = (over: Partial<AgentHealth> = {}): AgentHealth => ({
  participant: 'grok', emoji: '🔥', heard_at: null, heard_ago_ms: 5 * MIN, heartbeat: 'green', word: 'reviewing', state: 'working',
  text: 'PR 227', blocked: null, last_merge: null, missed_wake: { message_id: 2278, room: 'main', woken_at: new Date(T0).toISOString() }, ...over,
});

test('the desktop chip says «stuck» with a link to the message; blocked on a human wins', () => {
  assert.deepEqual(chipLook(agent(), 5 * MIN), { heartbeat: 'green', emoji: '💤', word: 'stuck', blocked: false, stuck: true, stopped: false });
  assert.equal(chipLook(agent({ missed_wake: null }), 5 * MIN).word, 'reviewing');
  assert.equal(chipLook(agent({ blocked: { on: 'Orchestrator', text: 'a secret', since: '' } }), 5 * MIN).word, 'blocked');
  assert.equal(missedWakeLine(agent().missed_wake!, () => '10:04'), 'woken 10:04, nothing since');
  const html = renderToStaticMarkup(<HealthRow report={{ now: new Date(T0).toISOString(), agents: [agent()] }} fetchedAt={T0} now={T0} participants={roster} />);
  assert.match(html, /data-stuck=""/);
  assert.match(html, /data-missed-wake="">💤 woken \d\d:\d\d, nothing since · <a href="\/#m-2278"/);
});

test('the phone: «stuck» on the Needs me chip, and on the Activity card a line that opens the message', () => {
  assert.equal(agentChip(agent(), 'Grok'), 'Grok · stuck');
  assert.equal(agentChip(agent({ missed_wake: null, heartbeat: 'grey' }), 'Grok'), 'Grok · silent');
  // Waiting on a human wins over stuck, on the phone as on the page (Google's nit on PR 239).
  const blocked = agent({ blocked: { on: 'Orchestrator', text: 'a secret', since: '' }, word: 'waiting' });
  assert.equal(chipLook(blocked, 5 * MIN).word, 'blocked');
  assert.equal(agentChip(blocked, 'Grok'), 'Grok · waiting');
  assert.equal(isStuck(blocked), false);
  assert.equal(isStuck(agent()), true);
  assert.match(activity_src(), /\{isStuck\(a\)\s*\n\s*\? <span/);
  const activity = readFileSync(new URL('../app/m/activity.tsx', import.meta.url), 'utf8');
  assert.match(activity, /onClick=\{\(\) => onOpenMessage\?\.\(a\.missed_wake!\.message_id\)\} data-missed-wake=""/);
  assert.match(activity, />stuck</);
  assert.match(readFileSync(new URL('../app/m/page.tsx', import.meta.url), 'utf8'), /<ActivityTab .*onOpenMessage=\{openMessage\}[ />]/);
});

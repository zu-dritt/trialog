// Decision cards say who they wait on (card rm_d36777da110d89b2): decision #1839 was addressed to
// the orchestrator, yet listed Grok and Google like pending votes, so it read as waiting on everyone.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { decisionWaiting } from '../lib/open-decisions';
import { DecisionCardView } from '../app/decisions';
import type { DecisionCard, DecisionPosition, Participant } from '../lib/shared';

const people: Participant[] = [
  { name: 'grok', kind: 'agent', label: 'Grok', color: 'orange' },
  { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' },
  { name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' },
  { name: 'google', kind: 'agent', label: 'Google', color: 'green' },
] as never;
const agree = (participant: string): DecisionPosition => ({ participant, stance: 'agree', note: null, updated_at: '2026-11-30T10:00:00.000Z' }) as never;
const object = (participant: string, note = 'not yet'): DecisionPosition => ({ participant, stance: 'object', note, updated_at: '2026-11-30T10:00:00.000Z' }) as never;
const card = (positions: DecisionPosition[]): DecisionCard => ({ id: 'dc_1', message_id: 1839, creator: 'grok', prompt: 'Ship v0.3 build 228 to Test?', created_at: '2026-11-30T09:00:00.000Z', agreed_at: null, positions, closed_at: null, closed_by: null, close_outcome: null, close_note: null });
const w = (positions: DecisionPosition[], recipient: string | null, me: string | null) => decisionWaiting(card(positions), recipient, people, me);

test('addressed to the orchestrator: only their answer is needed; the agents may weigh in', () => {
  const pending = w([agree('grok'), agree('google')], 'david', 'david');
  assert.equal(pending.tone, 'you');
  assert.equal(pending.banner, 'Waiting on you only');
  assert.deepEqual(pending.needed, ['david']);
  assert.deepEqual(pending.optional, ['grok', 'claude', 'google']);
  assert.equal(pending.footer, 'Only your answer decides. Others may weigh in.');

  // An agent looking at the same card: nothing for it to do.
  const seenByGrok = w([agree('grok')], 'david', 'grok');
  assert.equal(seenByGrok.tone, 'others');
  assert.equal(seenByGrok.banner, 'Waiting on Orchestrator — nothing for you yet');
  assert.equal(seenByGrok.footer, "Only Orchestrator's answer decides. Others may weigh in.");

  const agreed = w([agree('david')], 'david', 'david');
  assert.equal(agreed.tone, 'all-in');
  assert.equal(agreed.banner, 'All in', 'the agents not answering does not hold it up');

  const objected = w([object('david'), agree('grok')], 'david', 'grok');
  assert.equal(objected.banner, 'All in · Orchestrator objected');
});

test('addressed to an agent: only that agent is needed', () => {
  const pending = w([], 'claude', 'david');
  assert.equal(pending.tone, 'others');
  assert.equal(pending.banner, 'Waiting on Claude — nothing for you yet');
  assert.deepEqual(pending.optional, ['grok', 'david', 'google']);
  assert.equal(w([], 'claude', 'claude').banner, 'Waiting on you only');
  const objected = w([object('claude'), object('grok')], 'claude', 'david');
  assert.equal(objected.tone, 'all-in');
  assert.equal(objected.banner, 'All in · Grok, Claude objected');
});

test('addressed to all: everyone is needed', () => {
  const pending = w([agree('grok')], null, 'david');
  assert.equal(pending.tone, 'you');
  assert.equal(pending.banner, 'Waiting on you, and Claude, Google');
  assert.deepEqual(pending.optional, []);
  assert.equal(pending.footer, "Everyone's answer counts.");
  const mine = w([agree('david'), object('grok')], null, 'david');
  assert.equal(mine.tone, 'others');
  assert.equal(mine.banner, 'Waiting on Claude, Google — nothing for you yet · Grok objected');
  assert.equal(w(['grok', 'claude', 'david', 'google'].map(agree), null, 'david').banner, 'All in');
  // Read without a reader (no token yet): never «you».
  assert.equal(w([], null, null).tone, 'others');
});

test('the card: banner first, needed rows with a pill, the rest quieter as «may weigh in»', () => {
  const html = renderToStaticMarkup(<DecisionCardView card={card([agree('grok')])} me="david" participants={people} recipient="david" />);
  assert.match(html, /data-waiting="you"[^>]*>Waiting on you only</);
  assert.ok(html.indexOf('data-waiting=') < html.indexOf('<h3'), 'the banner is above the question');
  assert.match(html, /Needed/);
  assert.match(html, /data-needed="david"[^]*?waiting/);
  assert.match(html, /May weigh in \(not needed\)/);
  assert.match(html, /data-optional="grok"[^]*?Agree/);
  assert.match(html, /data-optional="google"[^]*?no answer, not needed/);
  assert.doesNotMatch(html, /…<\/li>|> …</, 'no pending «…» for anyone');
  assert.match(html, /Only your answer decides\. Others may weigh in\./);

  const all = renderToStaticMarkup(<DecisionCardView card={card(['grok', 'claude', 'david', 'google'].map(agree))} me="david" participants={people} recipient={null} />);
  assert.match(all, /data-waiting="all-in"[^>]*>All in</);
  assert.doesNotMatch(all, /May weigh in/);
  assert.match(all, /Everyone&#x27;s answer counts\./);
});

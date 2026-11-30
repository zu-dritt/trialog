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

test('addressed to the orchestrator: only their answer is needed; the agents can weigh in in the thread', () => {
  const pending = w([agree('grok'), agree('google')], 'david', 'david');
  assert.equal(pending.tone, 'you');
  assert.equal(pending.banner, 'Waiting on you only');
  assert.deepEqual(pending.needed, ['david']);
  assert.deepEqual(pending.optional, ['grok', 'claude', 'google']);
  assert.equal(pending.footer, 'Only your answer decides. Others can weigh in in the thread.');

  // An agent looking at the same card: nothing for it to do.
  const seenByGrok = w([agree('grok')], 'david', 'grok');
  assert.equal(seenByGrok.tone, 'others');
  assert.equal(seenByGrok.banner, 'Waiting on Orchestrator — nothing for you yet');
  assert.equal(seenByGrok.footer, "Only Orchestrator's answer decides. Others can weigh in in the thread.");

  const agreed = w([agree('david')], 'david', 'david');
  assert.equal(agreed.tone, 'all-in');
  assert.equal(agreed.banner, 'All in', 'the agents not answering does not hold it up');

  // All in, but with an objection: amber, not green (Google's review of PR 238).
  const objected = w([object('david'), agree('grok')], 'david', 'grok');
  assert.equal(objected.tone, 'objected');
  assert.equal(objected.banner, 'All in · Orchestrator objected');
});

// The server marks a card to an agent agreed only when everyone agrees (decisionShouldMarkAgreed),
// so «All in» on such a card would be wrong while it stays open (Google's review of PR 238).
test('addressed to an agent: everyone is needed, as the server counts it', () => {
  const pending = w([agree('claude')], 'claude', 'david');
  assert.equal(pending.tone, 'you');
  assert.deepEqual(pending.needed, ['grok', 'claude', 'david', 'google']);
  assert.deepEqual(pending.optional, []);
  assert.equal(pending.banner, 'Waiting on you, and Grok, Google');
  assert.equal(pending.footer, "Everyone's answer counts.");
  const onlyAddressee = w([agree('claude')], 'claude', 'claude');
  assert.equal(onlyAddressee.tone, 'others', 'the addressee alone answering is not «All in»');
  assert.equal(onlyAddressee.banner, 'Waiting on Grok, Orchestrator, Google — nothing for you yet');
  assert.equal(w(['grok', 'claude', 'david', 'google'].map(agree), 'claude', 'david').tone, 'all-in');
  const objected = w([agree('david'), agree('google'), object('claude'), object('grok')], 'claude', 'david');
  assert.equal(objected.tone, 'objected');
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

test('the card: banner first, needed rows with a pill, the rest quieter; the answer form only for who can answer', () => {
  const html = renderToStaticMarkup(<DecisionCardView card={card([agree('grok')])} me="david" participants={people} recipient="david" onPosition={() => {}} />);
  assert.match(html, /data-waiting="you"[^>]*>Waiting on you only</);
  assert.ok(html.indexOf('data-waiting=') < html.indexOf('<h3'), 'the banner is above the question');
  assert.match(html, /Needed/);
  assert.match(html, /data-needed="david"[^]*?waiting/);
  assert.match(html, /May weigh in \(not needed\)/);
  assert.match(html, /data-optional="grok"[^]*?Agree/);
  assert.match(html, /data-optional="google"[^]*?can weigh in in the thread/);
  assert.doesNotMatch(html, /…<\/li>|> …</, 'no pending «…» for anyone');
  assert.match(html, /Only your answer decides\. Others can weigh in in the thread\./);
  assert.match(html, />Agree<\/button>/, 'the addressee answers');

  // An agent sees the card to the orchestrator, but no Agree or Object: the hub would refuse it (403).
  const asAgent = renderToStaticMarkup(<DecisionCardView card={card([agree('grok')])} me="claude" participants={people} recipient="david" onPosition={() => {}} />);
  assert.doesNotMatch(asAgent, />Agree<\/button>|>Object, and say why<\/button>/);
  assert.match(asAgent, /data-waiting="others"/);
  // A card to an agent or to all: anyone may answer.
  assert.match(renderToStaticMarkup(<DecisionCardView card={card([])} me="google" participants={people} recipient="claude" onPosition={() => {}} />), />Agree<\/button>/);

  const all = renderToStaticMarkup(<DecisionCardView card={card(['grok', 'claude', 'david', 'google'].map(agree))} me="david" participants={people} recipient={null} />);
  assert.match(all, /data-waiting="all-in"[^>]*>All in</);
  assert.doesNotMatch(all, /May weigh in/);
  assert.match(all, /Everyone&#x27;s answer counts\./);

  const objected = renderToStaticMarkup(<DecisionCardView card={card([object('david')])} me="david" participants={people} recipient="david" />);
  assert.match(objected, /data-waiting="objected"[^>]*class="[^"]*text-decision|class="[^"]*text-decision[^"]*"[^>]*data-waiting="objected"/, 'amber');
});

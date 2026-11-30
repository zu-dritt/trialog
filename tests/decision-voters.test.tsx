// DECISION_VOTERS (#2379, the desks): with eight seats, a decision card to everyone would wait on every
// desk and never close. Only the voters' answers count on a card to everyone or to an agent; the others
// can't record one there and show as «can weigh in». Cards to a human are unchanged.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { PGlite } from '@electric-sql/pglite';
import { ConfigError, applyDecisionVoters, loadRoster, parseParticipants } from '../lib/participants';
import { canRecordDecisionPosition, decisionShouldMarkAgreed, decisionWaiting, openDecisionsFor, votersOf } from '../lib/open-decisions';
import { DecisionCardView } from '../app/decisions';
import { DecisionError, createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';
import type { DecisionCard, Participant } from '../lib/shared';

const SETTING = 'grok:agent,claude:agent,david:human:Orchestrator,google:agent,grok-desk-1:agent,grok-desk-2:agent,google-desk-1:agent,google-desk-2:agent';
const VOTERS = 'grok,claude,david,google';
const PEOPLE = applyDecisionVoters(VOTERS, parseParticipants(SETTING));
const NAMES = PEOPLE.map((p) => p.name);
const DESKS = ['grok-desk-1', 'grok-desk-2', 'google-desk-1', 'google-desk-2'];

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

test('DECISION_VOTERS: unset is everyone; a list marks the rest; an unknown name refuses to start', () => {
  const all = applyDecisionVoters(undefined, parseParticipants(SETTING));
  assert.equal(all.every((p) => p.voter !== false), true);
  assert.equal(applyDecisionVoters('  , ', parseParticipants(SETTING)).every((p) => p.voter !== false), true, 'empty: unset');
  assert.deepEqual(PEOPLE.filter((p) => p.voter === false).map((p) => p.name), DESKS);
  assert.deepEqual(votersOf(NAMES, PEOPLE), ['grok', 'claude', 'david', 'google']);
  assert.throws(() => applyDecisionVoters('grok,ghost', parseParticipants(SETTING)), (e: unknown) => e instanceof ConfigError && /DECISION_VOTERS names "ghost" who is not on PARTICIPANTS/.test(e.message));
  assert.throws(() => applyDecisionVoters('grok,<script>', parseParticipants(SETTING)), (e: unknown) => e instanceof ConfigError && !e.message.includes('<script>'), 'a malformed name is not repeated');
  const env: Record<string, string> = { PARTICIPANTS: SETTING, DECISION_VOTERS: VOTERS };
  for (const p of parseParticipants(SETTING)) env[`${p.name.toUpperCase().replace(/-/g, '_')}_TOKEN`] = `${p.name}-token-0123456789abcdef`;
  assert.deepEqual(loadRoster(env).voters, ['grok', 'claude', 'david', 'google']);
  assert.deepEqual(loadRoster({ ...env, DECISION_VOTERS: '' }).voters, NAMES);
  assert.throws(() => loadRoster({ ...env, DECISION_VOTERS: 'nobody' }), ConfigError);
});

test('who may answer: voters on a card to everyone or to an agent; on a card to a human, only that human', () => {
  assert.equal(canRecordDecisionPosition('grok', null, PEOPLE), true);
  assert.equal(canRecordDecisionPosition('grok-desk-1', null, PEOPLE), false, 'a desk on a card to everyone');
  assert.equal(canRecordDecisionPosition('google-desk-2', 'claude', PEOPLE), false, 'a desk on a card to an agent');
  assert.equal(canRecordDecisionPosition('google', 'claude', PEOPLE), true);
  assert.equal(canRecordDecisionPosition('david', 'david', PEOPLE), true, 'a card to a human: unchanged');
  assert.equal(canRecordDecisionPosition('grok', 'david', PEOPLE), false);
  assert.equal(canRecordDecisionPosition('grok-desk-1', 'grok-desk-1', PEOPLE), false, 'a card to a desk: still only voters answer');
  // Unset: everyone, as before.
  const all = applyDecisionVoters(undefined, parseParticipants(SETTING));
  assert.equal(canRecordDecisionPosition('grok-desk-1', null, all), true);
});

const card = (agree: string[]): Pick<DecisionCard, 'positions' | 'agreed_at' | 'closed_at'> => ({
  agreed_at: null, closed_at: null, positions: agree.map((participant) => ({ participant, stance: 'agree', note: null, updated_at: '' })) as never,
});

test('a card to everyone is agreed once the voters agree, and waits only on voters', () => {
  assert.equal(decisionShouldMarkAgreed(card(['grok', 'claude', 'david', 'google']), NAMES, null, PEOPLE), true, 'the desks are not needed');
  assert.equal(decisionShouldMarkAgreed(card(['grok', 'claude', 'david']), NAMES, null, PEOPLE), false);
  assert.equal(decisionShouldMarkAgreed(card(['grok', 'claude', 'david', 'google']), NAMES, 'claude', PEOPLE), true, 'to an agent: the voters');
  assert.equal(decisionShouldMarkAgreed(card(['david']), NAMES, 'david', PEOPLE), true, 'to a human: that human');
  const listing = { decision: { ...card(['grok']), id: 'd1', message_id: 1, prompt: 'p', creator: 'grok', created_at: '' }, recipient: null, room: 'main' } as never;
  assert.equal(openDecisionsFor([listing], 'claude', PEOPLE).length, 1);
  assert.equal(openDecisionsFor([listing], 'grok-desk-1', PEOPLE).length, 0, 'not waiting on a desk');
  const toDesk = { decision: { ...card([]), id: 'd2', message_id: 2, prompt: 'p', creator: 'grok', created_at: '' }, recipient: 'grok-desk-1', room: 'main' } as never;
  assert.equal(openDecisionsFor([toDesk], 'grok-desk-1', PEOPLE).length, 1, 'addressed to the desk: it is told');
});

const stores: [string, () => Promise<Store>][] = [
  ['memory', async () => createMemoryStore()],
  ['sql (PGlite)', async () => createSqlStore(pgliteDb(new PGlite()))],
];
for (const [name, make] of stores) {
  test(`${name}: a card to everyone closes on the voters; a desk gets «forbidden»`, async () => {
    const store = await make();
    const voters = votersOf(NAMES, PEOPLE);
    const created = (await store.createDecision({ creator: 'grok', prompt: 'Ship v0.3 build 280 to Test?' }, voters))!;
    const id = created.decision.id;
    await assert.rejects(store.recordDecisionPosition(id, 'grok-desk-1', 'agree', null, NAMES, undefined, PEOPLE), (e: unknown) => e instanceof DecisionError && e.reason === 'forbidden');
    for (const who of ['claude', 'david']) {
      const r = await store.recordDecisionPosition(id, who, 'agree', null, NAMES, undefined, PEOPLE);
      assert.equal(r.status === 'ok' && r.decision.agreed_at, null);
    }
    const last = await store.recordDecisionPosition(id, 'google', 'agree', null, NAMES, undefined, PEOPLE);
    assert.ok(last.status === 'ok' && last.decision.agreed_at, 'agreed without a single desk');
  });

  test(`${name}: a card to a human is unchanged with DECISION_VOTERS`, async () => {
    const store = await make();
    const created = (await store.createDecision({ creator: 'grok', prompt: 'Go?', recipient: 'david' }, votersOf(NAMES, PEOPLE)))!;
    await assert.rejects(store.recordDecisionPosition(created.decision.id, 'claude', 'agree', null, NAMES, undefined, PEOPLE), (e: unknown) => e instanceof DecisionError && e.reason === 'forbidden');
    const r = await store.recordDecisionPosition(created.decision.id, 'david', 'agree', null, NAMES, undefined, PEOPLE);
    assert.ok(r.status === 'ok' && r.decision.agreed_at);
  });
}

test('the card: voters needed, desks «can weigh in», no answer form for a desk, and the footer says who counts', () => {
  const full = { ...card(['grok']), id: 'dc_1', message_id: 1, creator: 'grok', prompt: 'Ship it?', created_at: '', closed_by: null, close_outcome: null, close_note: null } as DecisionCard;
  const w = decisionWaiting(full, null, PEOPLE, 'david');
  assert.deepEqual(w.needed, ['grok', 'claude', 'david', 'google']);
  assert.deepEqual(w.optional, DESKS);
  assert.equal(w.banner, 'Waiting on you, and Claude, Google');
  assert.equal(w.footer, 'Answers count from Grok, Claude, you, Google. Others can weigh in in the thread.');
  assert.equal(decisionWaiting(full, null, applyDecisionVoters(undefined, parseParticipants(SETTING)), 'david').footer, "Everyone's answer counts.", 'unset: as before');
  const asDesk = renderToStaticMarkup(<DecisionCardView card={full} me="grok-desk-1" participants={PEOPLE} recipient={null} onPosition={() => {}} />);
  assert.doesNotMatch(asDesk, />Agree<\/button>/, 'the hub would refuse a desk (403)');
  assert.match(asDesk, /data-optional="grok-desk-1"[^]*?can weigh in in the thread/);
  assert.match(renderToStaticMarkup(<DecisionCardView card={full} me="claude" participants={PEOPLE} recipient={null} onPosition={() => {}} />), />Agree<\/button>/);
});

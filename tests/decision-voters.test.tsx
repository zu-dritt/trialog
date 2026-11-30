// DECISION_VOTERS (#2379, the desks): with eight seats, a decision card to everyone would wait on every
// desk and never close. Only the voters' answers count on a card to everyone or to an agent; the others
// can't record one there and show as «can weigh in». Cards to a human are unchanged.
import { beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { PGlite } from '@electric-sql/pglite';
import { ConfigError, applyDecisionVoters, loadRoster, parseParticipants } from '../lib/participants';
import { canRecordDecisionPosition, creatorAgreesOnCreate, decisionPositionRefusal, decisionShouldMarkAgreed, decisionWaiting, openDecisionsFor, votersOf } from '../lib/open-decisions';
import { humansWaitedOn } from '../lib/board';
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

test('why not: a card to a human says «forbidden», a non-voter on any other card «not a voter»; the creator agrees only where they could', () => {
  assert.equal(decisionPositionRefusal('grok', 'david', PEOPLE), 'forbidden');
  assert.equal(decisionPositionRefusal('grok-desk-1', null, PEOPLE), 'not a voter');
  assert.equal(decisionPositionRefusal('grok-desk-1', 'claude', PEOPLE), 'not a voter');
  assert.equal(decisionPositionRefusal('grok', null, PEOPLE), null);
  assert.equal(creatorAgreesOnCreate('grok-desk-1', null, PEOPLE), false, 'a desk raising a card to everyone');
  assert.equal(creatorAgreesOnCreate('grok', null, PEOPLE), true);
  assert.equal(creatorAgreesOnCreate('grok', 'david', PEOPLE), true, 'a card to a human: as before');
  assert.equal(new DecisionError('not a voter').message, 'Only DECISION_VOTERS may Agree or Object on this card; others can weigh in in the thread.');
  assert.notEqual(new DecisionError('forbidden').message, new DecisionError('not a voter').message);
});

test('the board: a card to everyone waits only on human voters', () => {
  const people = applyDecisionVoters('grok,david', parseParticipants('grok:agent,david:human,ana:human'));
  const d = { decision: { id: 'dc_1', message_id: 1, prompt: 'x', closed_at: null, positions: [] }, recipient: null };
  assert.deepEqual(humansWaitedOn(d, ['david', 'ana'], people), ['david'], 'ana is no voter');
  assert.deepEqual(humansWaitedOn({ ...d, recipient: 'ana' }, ['david', 'ana'], people), ['ana'], 'a card to ana still waits on her');
  assert.deepEqual(humansWaitedOn(d, ['david', 'ana']), ['david', 'ana'], 'without a roster: every human, as before');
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
  assert.equal(openDecisionsFor([toDesk], 'grok-desk-1', PEOPLE).length, 0, 'addressed to a desk that is no voter: it can\'t answer, so it isn\'t asked');
  const toAgent = { decision: { ...card([]), id: 'd3', message_id: 3, prompt: 'p', creator: 'grok', created_at: '' }, recipient: 'claude', room: 'main' } as never;
  assert.equal(openDecisionsFor([toAgent], 'claude', PEOPLE).length, 1, 'addressed to a voter: asked');
});

const stores: [string, () => Promise<Store>][] = [
  ['memory', async () => createMemoryStore()],
  ['sql (PGlite)', async () => createSqlStore(pgliteDb(new PGlite()))],
];
for (const [name, make] of stores) {
  test(`${name}: a card to everyone closes on the voters; a desk gets «forbidden»`, async () => {
    const store = await make();
    const created = (await store.createDecision({ creator: 'grok', prompt: 'Ship v0.3 build 280 to Test?' }, NAMES, undefined, PEOPLE))!;
    assert.deepEqual(created.decision.positions.map((p) => p.participant), ['grok'], 'the creator agrees');
    const id = created.decision.id;
    await assert.rejects(store.recordDecisionPosition(id, 'grok-desk-1', 'agree', null, NAMES, undefined, PEOPLE), (e: unknown) => e instanceof DecisionError && e.reason === 'not a voter');
    for (const who of ['claude', 'david']) {
      const r = await store.recordDecisionPosition(id, who, 'agree', null, NAMES, undefined, PEOPLE);
      assert.equal(r.status === 'ok' && r.decision.agreed_at, null);
    }
    const last = await store.recordDecisionPosition(id, 'google', 'agree', null, NAMES, undefined, PEOPLE);
    assert.ok(last.status === 'ok' && last.decision.agreed_at, 'agreed without a single desk');
  });

  test(`${name}: a card to a human is unchanged with DECISION_VOTERS`, async () => {
    const store = await make();
    const created = (await store.createDecision({ creator: 'grok', prompt: 'Go?', recipient: 'david' }, NAMES, undefined, PEOPLE))!;
    await assert.rejects(store.recordDecisionPosition(created.decision.id, 'claude', 'agree', null, NAMES, undefined, PEOPLE), (e: unknown) => e instanceof DecisionError && e.reason === 'forbidden');
    const r = await store.recordDecisionPosition(created.decision.id, 'david', 'agree', null, NAMES, undefined, PEOPLE);
    assert.ok(r.status === 'ok' && r.decision.agreed_at);
  });

  test(`${name}: a voter's own Agree never closes a card to a human, even when they are the only voter`, async () => {
    const store = await make();
    const onlyGrok = applyDecisionVoters('grok', parseParticipants(SETTING));
    const created = (await store.createDecision({ creator: 'grok', prompt: 'Go?', recipient: 'david' }, NAMES, undefined, onlyGrok))!;
    assert.equal(created.decision.agreed_at, null, 'still waiting on David');
    const toAll = (await store.createDecision({ creator: 'grok', prompt: 'Rename the room?' }, NAMES, undefined, onlyGrok))!;
    assert.ok(toAll.decision.agreed_at, 'to everyone: the only voter has agreed');
  });

  test(`${name}: a desk raising a card to everyone doesn't agree on it; the voters decide`, async () => {
    const store = await make();
    const created = (await store.createDecision({ creator: 'grok-desk-1', prompt: 'Split the room?' }, NAMES, undefined, PEOPLE))!;
    assert.deepEqual(created.decision.positions, []);
    let last;
    for (const who of ['grok', 'claude', 'david', 'google']) last = await store.recordDecisionPosition(created.decision.id, who, 'agree', null, NAMES, undefined, PEOPLE);
    assert.ok(last?.status === 'ok' && last.decision.agreed_at);
    assert.equal(last.decision.positions.some((p) => p.participant === 'grok-desk-1'), false);
  });
}

const TOKENS = Object.fromEntries(parseParticipants(SETTING).map((p) => [p.name, `${p.name}-voters-token-0123456789abcdef`]));
type Handler = (request: Request, ctx?: { params: Promise<{ id: string }> }) => Promise<Response>;
let createRoute: { POST: Handler };
let positionRoute: { PUT: Handler };
beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.PARTICIPANTS = SETTING;
  process.env.DECISION_VOTERS = VOTERS;
  for (const [n, t] of Object.entries(TOKENS)) process.env[`${n.toUpperCase().replace(/-/g, '_')}_TOKEN`] = t;
  createRoute = (await import('../app/api/decisions/route')) as unknown as typeof createRoute;
  positionRoute = (await import('../app/api/decisions/[id]/route')) as unknown as typeof positionRoute;
});

test('the API: a desk gets 403 with its own message; a card to everyone closes on the four voters', async () => {
  const call = (who: string, path: string, method: string, body: unknown) => new Request(`http://hub.test${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKENS[who]}` }, body: JSON.stringify(body) });
  const created = await createRoute.POST(call('grok', '/api/decisions', 'POST', { prompt: 'Ship v0.3 build 280 to Test?' }));
  assert.equal(created.status, 201);
  const { decision } = await created.json() as { decision: DecisionCard };
  const put = (who: string) => positionRoute.PUT(call(who, `/api/decisions/${decision.id}`, 'PUT', { stance: 'agree' }), { params: Promise.resolve({ id: decision.id }) });
  const desk = await put('google-desk-2');
  assert.equal(desk.status, 403);
  assert.match((await desk.json() as { error: string }).error, /Only DECISION_VOTERS may Agree or Object on this card; others can weigh in in the thread/);
  for (const who of ['claude', 'david']) assert.equal((await put(who)).status, 200);
  const last = await put('google');
  assert.ok((await last.json() as { decision: DecisionCard }).decision.agreed_at);
  const toDavid = await createRoute.POST(call('grok', '/api/decisions', 'POST', { prompt: 'Go?', to: 'david' }));
  const human = (await toDavid.json() as { decision: DecisionCard }).decision;
  const refused = await positionRoute.PUT(call('claude', `/api/decisions/${human.id}`, 'PUT', { stance: 'agree' }), { params: Promise.resolve({ id: human.id }) });
  assert.equal(refused.status, 403);
  assert.match((await refused.json() as { error: string }).error, /Only the person this decision is addressed to/);
});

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

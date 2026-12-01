// The «Where are we» board (lib/board.ts, GET /api/board): tiles, one line per thing in flight with
// its dot and who it waits on, runs left only when a seat reports them, and the route.
import { afterAll, beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { boardReport, cardItem, humansWaitedOn, prItem, runsLeftIn, runsLeftOf, type OpenDecision } from '../lib/board';
import { healthReport, type AgentHealth, type HealthReport } from '../lib/health';
import type { DayPr, PrsDayReport } from '../lib/prs-day';
import type { RoadmapItem } from '../lib/roadmap';
import type { Participant } from '../lib/shared';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';

const REPO = 'zu-dritt/trialog';
const NOW = Date.parse('2026-11-30T11:00:00Z');
const MIN = 60_000;
const roster: Participant[] = [
  { name: 'claude', kind: 'agent', color: 0, label: 'Claude' },
  { name: 'grok', kind: 'agent', color: 1, label: 'Grok' },
  { name: 'google', kind: 'agent', color: 2, label: 'Google' },
  { name: 'david', kind: 'human', color: 3, label: 'Orchestrator' },
];

const pr = (number: number, hub: Partial<DayPr['hub']> = {}, over: Partial<DayPr> = {}): DayPr => ({
  number, title: `PR title ${number}`, url: `https://github.com/${REPO}/pull/${number}`, author_agent: 'claude', author_line: 'Claude', author_source: 'line',
  merged_by: null, additions: 1, deletions: 1, opened_at: '2026-11-30T09:00:00Z', merged_at: null, review_events: [],
  hub: { review_asked: null, review_answered: null, review_ms: null, ...hub }, ...over,
});
const step = (sender: string, excerpt: string) => ({ message_id: 1, sender, at: '2026-11-30T10:00:00Z', excerpt });
const agent = (participant: string, over: Partial<AgentHealth> = {}): AgentHealth => ({
  participant, emoji: '', heard_at: null, heard_ago_ms: MIN, heartbeat: 'green', word: 'building', state: 'working', text: '', blocked: null, last_merge: null, missed_wake: null, ...over,
});
const card = (id: string, over: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id, column: 'now', position: 0, title: `Card ${id}`, note: '', owner: 'claude', updated_by: 'claude', updated_at: '', progress: null, status: '', progress_at: null,
  description: '', attachments: [], reviewer: null, raised_by: null, moved_by: null, moved_at: null, entered_next_at: null, brain: '', costs: [], ...over,
});
const decision = (id: string, prompt: string, recipient: string | null = 'david', over: Partial<OpenDecision['decision']> = {}): OpenDecision => ({
  decision: { id, message_id: 900, prompt, closed_at: null, positions: [], ...over }, recipient,
});
const ctx = (over: { agents?: AgentHealth[]; humanDecisions?: OpenDecision[]; merged?: Set<number> } = {}) => ({
  roster, agents: [agent('claude'), agent('grok'), agent('google')], repo: REPO, now: NOW, ...over,
  humanDecisions: (over.humanDecisions ?? []).map((d) => ({ ...d, waiting: humansWaitedOn(d, ['david']) })).filter((d) => d.waiting.length),
});

test('a PR: green while building, amber on a review, a merge or changes, red on a human', () => {
  assert.deepEqual([prItem(pr(1), ctx()).dot, prItem(pr(1), ctx()).waits_on], ['green', 'Claude building']);
  const review = prItem(pr(2, { review_asked: step('claude', 'Google, please review PR 2') }), ctx());
  assert.deepEqual([review.dot, review.waits_on], ['amber', 'Google: review'], 'the reviewer named in the ask');
  assert.equal(prItem(pr(2, { review_asked: step('claude', 'please review PR 2') }), ctx()).waits_on, 'review', 'nobody named');
  const approved = prItem(pr(3, { review_asked: step('claude', 'Grok, review PR 3'), review_answered: { ...step('grok', 'Approved'), outcome: 'approved' } }), ctx());
  assert.deepEqual([approved.dot, approved.waits_on], ['amber', 'Grok: merge'], 'the reviewer merges');
  const changes = prItem(pr(4, { review_asked: step('claude', 'review PR 4'), review_answered: { ...step('google', 'must-fix'), outcome: 'changes_requested' } }), ctx());
  assert.deepEqual([changes.dot, changes.waits_on, changes.note], ['amber', 'Claude: changes', 'asked by Google']);
  const red = prItem(pr(5, { review_asked: step('claude', 'review PR 5') }), ctx({ humanDecisions: [decision('dc_1', 'Merge PR 5 into test?')] }));
  assert.deepEqual([red.dot, red.waits_on], ['red', 'Orchestrator'], 'a decision card to a human wins');
  const blocked = prItem(pr(6), ctx({ agents: [agent('claude', { blocked: { on: 'Orchestrator', text: 'a secret for PR 6', since: '' } })] }));
  assert.deepEqual([blocked.dot, blocked.waits_on], ['red', 'Orchestrator']);
  assert.equal(prItem(pr(7), ctx({ agents: [agent('claude', { blocked: { on: 'Orchestrator', text: 'a secret for PR 8', since: '' } })] })).dot, 'green', 'blocked on something else');
  assert.equal(prItem(pr(8), ctx()).href, `https://github.com/${REPO}/pull/8`);
});

test('a Now card: green with its owner at work, amber without an owner or with a quiet one, red on a human', () => {
  const green = cardItem(card('rm_aaaaaaaa', { status: 'store done' }), ctx());
  assert.deepEqual([green.dot, green.waits_on, green.note, green.href], ['green', 'Claude building', 'store done', '/roadmap#rm_aaaaaaaa']);
  assert.deepEqual([cardItem(card('rm_bbbbbbbb', { owner: null }), ctx()).dot, cardItem(card('rm_bbbbbbbb', { owner: null }), ctx()).waits_on], ['amber', 'an owner']);
  assert.equal(cardItem(card('rm_cccccccc'), ctx({ agents: [agent('claude', { heartbeat: 'grey' })] })).waits_on, 'Claude: silent');
  assert.equal(cardItem(card('rm_cccccccc'), ctx({ agents: [agent('claude', { missed_wake: { message_id: 1, room: 'main', woken_at: '' } })] })).waits_on, 'Claude: stuck');
  const blocked = cardItem(card('rm_dddddddd'), ctx({ agents: [agent('claude', { blocked: { on: 'Orchestrator', text: 'the go', since: '' } })] }));
  assert.deepEqual([blocked.dot, blocked.waits_on], ['red', 'Orchestrator']);
  const named = cardItem(card('rm_eeeeeeee'), ctx({ humanDecisions: [decision('dc_2', 'Build rm_eeeeeeee now?')] }));
  assert.deepEqual([named.dot, named.waits_on], ['red', 'Orchestrator']);
  assert.deepEqual([cardItem(card('rm_ffffffff', { owner: 'david' }), ctx()).dot, cardItem(card('rm_ffffffff', { owner: 'david' }), ctx()).waits_on], ['red', 'Orchestrator'], 'a human owner');
});

test('a decision waits on the humans who haven\'t answered: to one human, or to everyone (no recipient)', () => {
  const humans = ['david', 'ana'];
  assert.deepEqual(humansWaitedOn(decision('dc_1', 'x', 'david'), humans), ['david']);
  assert.deepEqual(humansWaitedOn(decision('dc_2', 'x', null), humans), ['david', 'ana'], 'to everyone: every human');
  assert.deepEqual(humansWaitedOn(decision('dc_3', 'x', null, { positions: [{ participant: 'david', stance: 'agree' } as never] }), humans), ['ana']);
  assert.deepEqual(humansWaitedOn(decision('dc_4', 'x', 'grok'), humans), [], 'to an agent');
  assert.deepEqual(humansWaitedOn(decision('dc_5', 'x', null, { agreed_at: '2026-11-30T10:00:00Z' }), humans), [], 'agreed');
  assert.deepEqual(humansWaitedOn(decision('dc_6', 'x', null, { closed_at: '2026-11-30T10:00:00Z' }), humans), [], 'closed');
  const red = prItem(pr(9), ctx({ humanDecisions: [decision('dc_7', 'Ship PR 9?', null)] }));
  assert.deepEqual([red.dot, red.waits_on], ['red', 'Orchestrator'], 'a card to everyone that names the PR');
});

test('a card\'s own words: «⛔ …» or «waiting on the orchestrator» is red unless a merge settled it; «in review» is amber', () => {
  const blocked = cardItem(card('rm_gggggggg', { note: '⛔ needs the go on the mock' }), ctx());
  assert.deepEqual([blocked.dot, blocked.waits_on, blocked.note], ['red', 'Orchestrator', '⛔ needs the go on the mock']);
  assert.equal(cardItem(card('rm_gggggggg', { note: 'waiting on the orchestrator' }), ctx()).dot, 'red');
  assert.equal(cardItem(card('rm_gggggggg', { note: 'waiting on David' }), ctx()).dot, 'red', 'by a human name too');
  assert.equal(cardItem(card('rm_gggggggg', { note: '⛔ Ship it PR 9' }), ctx({ merged: new Set([9]) })).dot, 'green', 'settled by the merge');
  assert.equal(cardItem(card('rm_gggggggg', { note: '⛔ Ship it PR 9' }), ctx()).dot, 'red', 'not merged yet');
  const review = cardItem(card('rm_gggggggg', { note: 'PR 9 in review', reviewer: 'grok' }), ctx());
  assert.deepEqual([review.dot, review.waits_on], ['amber', 'Grok: review']);
  assert.equal(cardItem(card('rm_gggggggg', { note: 'the «Waiting on you» chip' }), ctx()).dot, 'green', 'a quoted name is not a wait');
});

test('runs left: read from a seat\'s flight or live status, the newest; none means no tile', () => {
  assert.equal(runsLeftIn('reviewing PR 251 · 12 runs left'), 12);
  assert.equal(runsLeftIn('Runs left today: 3'), 3);
  assert.equal(runsLeftIn('1 run left'), 1);
  assert.equal(runsLeftIn('running the tests'), null);
  const flights = [{ participant: 'google', state: 'working' as const, text: 'review · 7 runs left', since: '', updated_at: '2026-11-30T10:00:00Z', last_message_at: null }];
  const statuses = [
    { participant: 'google', text: 'runs left: 5', expires_at: '2026-11-30T12:00:00Z', updated_at: '2026-11-30T10:30:00Z' },
    { participant: 'grok', text: '9 runs left', expires_at: '2026-11-30T10:59:00Z', updated_at: '2026-11-30T10:40:00Z' },
  ];
  assert.deepEqual(runsLeftOf(roster, flights, statuses, NOW), [{ participant: 'google', left: 5, at: '2026-11-30T10:30:00Z' }], 'the newest; an expired status does not count');
  assert.deepEqual(runsLeftOf(roster, [], [], NOW), []);
  const idle = [{ ...flights[0], state: 'idle' as const, updated_at: '2026-11-30T10:50:00Z', text: '2 runs left' }];
  assert.deepEqual(runsLeftOf(roster, idle, [], NOW), [], 'an idle flight is not a report');
});

const prsDay = (over: Partial<PrsDayReport> = {}): PrsDayReport => ({
  date: '2026-11-30', time_zone: 'Europe/Zurich', repo: REPO, base: 'playground', source: 'graphql', fetched_at: new Date(NOW).toISOString(), problem: null,
  merged: [pr(240, {}, { merged_at: '2026-11-30T08:00:00Z' }), pr(241, {}, { merged_at: '2026-11-30T09:00:00Z' })], open_in_review: [], per_agent: {}, ...over,
});
const health = (agents: AgentHealth[] = [agent('claude'), agent('grok'), agent('google')]): HealthReport => ({ now: new Date(NOW).toISOString(), agents });

test('the report: tiles, red first, and a decision to a human that names nothing in flight gets its own red line', () => {
  const report = boardReport({
    now: NOW, roster, repo: REPO, build: { version: 'v0.3', build: '258' }, flights: [], statuses: [],
    prsDay: prsDay({ open_in_review: [pr(250), pr(251, { review_asked: step('claude', 'Google, review PR 251') })] }),
    roadmap: [card('rm_aaaaaaaa'), card('rm_bbbbbbbb', { column: 'next' }), card('rm_cccccccc', { owner: null })],
    health: health(),
    decisions: [
      decision('dc_1', 'Merge PR 250 to test?'),
      decision('dc_2', 'Turn on the iPhone push for everyone?'),
      decision('dc_3', 'Already answered', 'david', { positions: [{ participant: 'david', stance: 'agree', note: null, at: '' } as never] }),
      decision('dc_4', 'To an agent', 'grok'),
      decision('dc_5', 'Closed', 'david', { closed_at: '2026-11-30T10:00:00Z' }),
      decision('dc_6', 'To everyone, and the orchestrator has not answered', null, { positions: [{ participant: 'claude', stance: 'agree' } as never] }),
    ],
  });
  assert.deepEqual(report.tiles, { merged_today: { count: 2, date: '2026-11-30', fetched_at: new Date(NOW).toISOString() }, live: { version: 'v0.3', build: '258' }, now_cards: 2, runs_left: [] });
  const empty = { now: NOW, roster, repo: REPO, flights: [], statuses: [], prsDay: prsDay(), roadmap: [], health: health(), decisions: [] };
  assert.deepEqual(boardReport({ ...empty, build: { version: 'v0.3', build: '285', pr: '190' } }).tiles.live, { version: 'v0.3', build: '285', pr: '190' }, 'the Playground: the PR beside the build');
  assert.deepEqual(boardReport({ ...empty, build: { version: 'v0.3', build: '190', pr: '190' } }).tiles.live, { version: 'v0.3', build: '190' }, 'the live hub: the build is the PR');
  assert.deepEqual(report.items.map((i) => [i.key, i.dot, i.waits_on]), [
    ['pr-250', 'red', 'Orchestrator'],
    ['decision-dc_2', 'red', 'Orchestrator'],
    ['decision-dc_6', 'red', 'Orchestrator'],
    ['pr-251', 'amber', 'Google: review'],
    ['card-rm_cccccccc', 'amber', 'an owner'],
    ['card-rm_aaaaaaaa', 'green', 'Claude building'],
  ]);
  assert.equal(report.items[1].href, '/?msg=900');
  const offline = boardReport({ now: NOW, roster, repo: REPO, build: { version: '', build: '' }, flights: [], statuses: [], prsDay: prsDay({ fetched_at: null, merged: [], problem: 'GitHub answered 503' }), roadmap: [], health: health(), decisions: [] });
  assert.equal(offline.tiles.merged_today.count, null, 'GitHub never read: unknown, not zero');
  assert.equal(offline.problem, 'GitHub answered 503');
});

// ---- From the store, as the route reads it, on both stores -------------------------------------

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

for (const [name, make] of stores) {
  test(`${name}: Now cards, open decisions to a human and flights from the store make the board`, async () => {
    const store = await make();
    const names = roster.map((p) => p.name);
    const now = await store.addRoadmapItem({ column: 'now', title: 'Where are we board', note: '', owner: 'claude', by: 'claude' });
    await store.addRoadmapItem({ column: 'next', title: 'Later thing', note: '', owner: null, by: 'grok' });
    assert.ok(now);
    const asked = await store.createDecision({ creator: 'claude', prompt: `Go on ${now.id}?`, recipient: 'david', reply_to: null, room: 'main' }, names);
    await store.createDecision({ creator: 'grok', prompt: 'To Claude only', recipient: 'claude', reply_to: null, room: 'main' }, names);
    assert.ok(asked);
    await store.setFlight({ participant: 'google', state: 'working', text: 'reviewing · 4 runs left' });
    const cards = await store.listDecisions(null, 'open');
    const messages = await store.listMessagesByIds(cards.map((c) => c.message_id));
    const recipientOf = new Map(messages.map((m) => [m.id, m.recipient ?? null]));
    const flights = await store.listFlights();
    const statuses = await store.listStatuses();
    const report = boardReport({
      now: Date.now(), roster, repo: REPO, build: { version: 'v0.3', build: '258' }, flights, statuses, prsDay: prsDay(), roadmap: await store.listRoadmap(),
      health: healthReport({ roster, flights, statuses, merges: [], repo: REPO, now: Date.now() }),
      decisions: cards.map((decision) => ({ decision, recipient: recipientOf.get(decision.message_id) ?? null })),
    });
    assert.equal(report.tiles.now_cards, 1);
    assert.deepEqual(report.tiles.runs_left.map((r) => [r.participant, r.left]), [['google', 4]]);
    assert.deepEqual(report.items.map((i) => [i.key, i.dot, i.waits_on]), [[`card-${now.id}`, 'red', 'Orchestrator']], 'the decision names the card: one line, red');
  });
}

// ---- The route ------------------------------------------------------------------------------------

const TOKENS = { ana: 'ana-board-token-0123456789abcdef' };
type Handler = (request: Request) => Promise<Response>;
let getRoute: Handler;
beforeAll(async () => {
  delete process.env.DATABASE_URL;
  delete process.env.TRIALOG_REPO;
  process.env.PARTICIPANTS = 'ana:human:Ana,scout:agent';
  process.env.ANA_TOKEN = TOKENS.ana;
  process.env.SCOUT_TOKEN = 'scout-board-token-0123456789ab';
  (globalThis as { __collabHubStore?: unknown }).__collabHubStore = undefined;
  ({ GET: getRoute } = (await import('../app/api/board/route')) as unknown as { GET: Handler });
});
afterAll(() => { for (const n of ['PARTICIPANTS', 'ANA_TOKEN', 'SCOUT_TOKEN']) delete process.env[n]; });

test('GET /api/board needs a token, and answers without a repository (no GitHub read)', async () => {
  assert.equal((await getRoute(new Request('http://hub.test/api/board'))).status, 401);
  const res = await getRoute(new Request('http://hub.test/api/board', { headers: { Authorization: `Bearer ${TOKENS.ana}` } }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as ReturnType<typeof boardReport>;
  assert.equal(body.tiles.merged_today.count, null);
  assert.match(body.problem ?? '', /TRIALOG_REPO/);
  assert.deepEqual(body.items, []);
  assert.deepEqual(body.tiles.runs_left, []);
});

// Latency targets (card «Code Red: every agent answers within minutes»): how long a PR waits for its
// next step, late past 10 min for a merge (approved and green) and 30 min for a review.
const at = (minAgo: number) => new Date(NOW - minAgo * MIN).toISOString();
const asked = (minAgo: number) => ({ message_id: 1, sender: 'claude', at: at(minAgo), excerpt: 'Google, please review PR 270' });
const approved = (minAgo: number) => ({ message_id: 2, sender: 'google', at: at(minAgo), excerpt: 'Approved PR 270', outcome: 'approved' as const });

test('approved and green: «approved and green for N min, not merged», late past 10 min; who merges on the right', () => {
  const late = prItem(pr(270, { review_asked: asked(60), review_answered: approved(14) }, { ci: 'success' }), ctx());
  assert.deepEqual([late.note, late.waited_min, late.late, late.waits_on, late.dot], ['approved and green for 14 min, not merged', 14, true, 'Google: merge', 'amber']);
  const fresh = prItem(pr(270, { review_asked: asked(60), review_answered: approved(10) }, { ci: 'success' }), ctx());
  assert.deepEqual([fresh.waited_min, fresh.late], [10, false], 'ten minutes is still on time');
  // A red or running CI is said on the line's second row too (waited_min set), never «late» (Google, #2508).
  const red = prItem(pr(270, { review_answered: approved(40) }, { ci: 'failure' }), ctx());
  assert.deepEqual([red.note, red.waited_min, red.late], ['approved 40 min ago; CI failed', 40, false]);
  const running = prItem(pr(270, { review_answered: approved(40) }, { ci: 'pending' }), ctx());
  assert.deepEqual([running.note, running.waited_min, running.late], ['approved 40 min ago; CI running', 40, false]);
  const unknown = prItem(pr(270, { review_answered: approved(40) }, { ci: null }), ctx());
  assert.deepEqual([unknown.note, unknown.late], ['approved 40 min ago, not merged', false], 'without a known green, the time but not «late»');
});

test('asked, no review: «asked N min ago, no review», late past 30 min; the reviewer on the right', () => {
  const late = prItem(pr(270, { review_asked: asked(45) }), ctx());
  assert.deepEqual([late.note, late.waited_min, late.late, late.waits_on], ['asked 45 min ago, no review', 45, true, 'Google: review']);
  assert.equal(prItem(pr(270, { review_asked: asked(30) }), ctx()).late, false);
  assert.equal(prItem(pr(270), ctx()).waited_min, null, 'not asked yet: no clock');
});

test('the board puts the late ones first within their colour, the longest wait first', () => {
  const prsDay = { date: '2026-11-30', time_zone: 'Europe/Zurich', repo: REPO, base: 'playground', source: 'graphql', fetched_at: at(0), problem: null, merged: [], per_agent: {},
    open_in_review: [
      pr(271, { review_asked: asked(5) }),
      pr(272, { review_asked: asked(40) }),
      pr(273, { review_answered: approved(25) }, { ci: 'success' }),
    ] } as PrsDayReport;
  const health = { now: at(0), agents: [agent('claude'), agent('grok'), agent('google')] } as HealthReport;
  const report = boardReport({ now: NOW, roster, repo: REPO, prsDay, roadmap: [], health, decisions: [], flights: [], statuses: [], build: { version: 'v0.3', build: '270' } });
  assert.deepEqual(report.items.map((i) => [i.key, i.late]), [['pr-272', true], ['pr-273', true], ['pr-271', false]]);
});

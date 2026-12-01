// One day's pull requests in detail (cards «PRs today: tap the counter», «Review latency»): GitHub
// read by GraphQL with a token and by REST without, the hub's review ask and answer, on PGlite and
// in memory.
import { afterAll, beforeAll, beforeEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { authorAgent, ciOf, clearPrsDayCache, dayBounds, fetchPrsDay, hubReview, loadPrsDay, parseDay, reviewOutcome } from '../lib/prs-day';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';

const REPO = 'zu-dritt/trialog';
const TOKEN_ENV = { TRIALOG_REPO: REPO, TRIALOG_GITHUB_TOKEN: 'test-github-token-not-real' };
const NO_TOKEN_ENV = { TRIALOG_REPO: REPO };
const NOW = Date.parse('2026-11-30T11:30:00.000Z'); // 12:30 in Zurich

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

const node = (n: number, over: Record<string, unknown> = {}) => ({
  number: n, title: `PR ${n} title`, url: `https://github.com/${REPO}/pull/${n}`,
  body: `What it does.\n\nAuthor agent: Claude (Opus 5.5 · High)\n\nhuman estimate 1 h · actual ~20 min`,
  createdAt: '2026-11-30T08:00:00Z', mergedAt: '2026-11-30T10:17:00Z', isDraft: false, additions: 80, deletions: 17, baseRefName: 'playground',
  author: { login: 'zu-zweit' }, mergedBy: { login: 'zu-zweit' },
  reviews: { nodes: [{ state: 'APPROVED', submittedAt: '2026-11-30T10:10:00Z', body: 'Reviewed by Google: LGTM', author: { login: 'zu-zweit' } }] },
  comments: { nodes: [{ createdAt: '2026-11-30T09:00:00Z', body: 'Fixed in 074ab7c', author: { login: 'zu-zweit' } }] },
  ...over,
});

function graphqlFetch(merged: unknown[], open: unknown[], calls: { url: string; body: string }[] = []): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') });
    return new Response(JSON.stringify({ data: { merged: { nodes: merged }, open: { nodes: open } } }), { status: 200 });
  }) as typeof fetch;
}

beforeEach(() => clearPrsDayCache());

test('a day is a real calendar date; its bounds follow Zurich, also when the clocks change', () => {
  assert.equal(parseDay('2026-11-30'), '2026-11-30');
  for (const bad of ['2026-11-31', '2026-13-01', '30.11.2026', '2026-1-3', '', null, undefined]) assert.equal(parseDay(bad as string), null, String(bad));
  const nov = dayBounds('2026-11-30');
  assert.equal(new Date(nov.from).toISOString(), '2026-11-29T23:00:00.000Z');
  assert.equal(nov.to - nov.from, 24 * 3_600_000);
  const autumn = dayBounds('2026-10-25');
  assert.equal(new Date(autumn.from).toISOString(), '2026-10-24T22:00:00.000Z');
  assert.equal(autumn.to - autumn.from, 25 * 3_600_000, 'the day the clocks go back has 25 hours');
});

test('the author agent comes from the «Author agent:» line, else a signature, else «unknown»', () => {
  assert.deepEqual(authorAgent('x\nAuthor agent: Claude (Opus 5.5 · High)\ny'), { agent: 'claude', line: 'Claude (Opus 5.5 · High)', source: 'line' });
  assert.deepEqual(authorAgent('**Author agent:** Grok'), { agent: 'grok', line: 'Grok', source: 'line' });
  assert.deepEqual(authorAgent('author agent: Google (Gemini)\n🤖 Generated with [Claude Code](https://claude.com/claude-code)'), { agent: 'google', line: 'Google (Gemini)', source: 'line' }, 'the line wins');
  // The two signatures seen on playground's merges of 30 Nov.
  assert.deepEqual(authorAgent('<!-- CURSOR_AGENT_PR_BODY_BEGIN -->\nAn agent (Grok 4.7) wrote this.'), { agent: 'grok', line: null, source: 'signature' });
  assert.deepEqual(authorAgent('Docs.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)'), { agent: 'claude', line: null, source: 'signature' });
  assert.deepEqual(authorAgent('<!-- CURSOR_AGENT_PR_BODY_BEGIN --><a href="https://cursor.com/agents/x">Open in Cursor</a>'), { agent: 'unknown', line: null, source: 'unknown' }, 'a bare tool footer names no agent');
  assert.deepEqual(authorAgent('no line here'), { agent: 'unknown', line: null, source: 'unknown' });
  assert.deepEqual(authorAgent(null), { agent: 'unknown', line: null, source: 'unknown' });
  // The roster name, lower case, however the body spells it (Google's nit on PR 251).
  for (const body of ['Author agent: Claude', 'Author agent: claude (Opus 5.5)', '**Author agent:** CLAUDE', 'Docs.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)']) {
    assert.equal(authorAgent(body).agent, 'claude', body);
  }
  assert.equal(authorAgent('An agent (GROK 4.7) wrote this.').agent, 'grok');
});

test('what a review answer says: changes win over approval; neither is no answer', () => {
  assert.equal(reviewOutcome('Approved PR 242, merging'), 'approved');
  assert.equal(reviewOutcome('LGTM on PR 244'), 'approved');
  assert.equal(reviewOutcome('Google requested changes on PR 238 (#2337), two must-fixes'), 'changes_requested');
  assert.equal(reviewOutcome('Requesting two changes on PR 238'), 'changes_requested');
  assert.equal(reviewOutcome('Must-fix: gate the form'), 'changes_requested');
  assert.equal(reviewOutcome('Please review PR 242'), null);
  assert.equal(reviewOutcome('PR 242 is green'), null);
});

test('the hub review: the first ask, then the first answer by someone else; hub notices left out', () => {
  const at = (min: number) => new Date(Date.parse('2026-11-30T09:00:00Z') + min * 60_000).toISOString();
  const r = hubReview([
    { id: 14, sender: 'google', created_at: at(40), text: 'Approved PR 242' },
    { id: 10, sender: 'hub', created_at: at(0), text: 'CI is red on PR 242, please review the log' },
    { id: 11, sender: 'claude', created_at: at(5), text: 'Google, please review PR 242' },
    { id: 12, sender: 'claude', created_at: at(6), text: 'LGTM from me on PR 242 (author)' },
    { id: 13, sender: 'claude', created_at: at(7), text: 'Second ask: review PR 242' },
  ]);
  assert.equal(r.review_asked?.message_id, 11);
  assert.equal(r.review_answered?.message_id, 14, 'the author approving their own PR is not the answer');
  assert.equal(r.review_answered?.outcome, 'approved');
  assert.equal(r.review_ms, 35 * 60_000);
  assert.deepEqual(hubReview([{ id: 1, sender: 'google', created_at: at(0), text: 'Approved PR 242' }]), { review_asked: null, review_answered: null, review_ms: null }, 'no ask, no answer');
});

test('only the one who asked reopens a round, and only before the merge (Google, #2519)', () => {
  const at = (min: number) => new Date(Date.parse('2026-11-30T09:00:00Z') + min * 60_000).toISOString();
  const msg = (id: number, sender: string, min: number, text: string) => ({ id, sender, created_at: at(min), text });
  const approved = [
    msg(1, 'claude', 0, 'Google, please review PR 274'),
    msg(2, 'google', 30, 'Approved PR 274'),
  ];
  // Grok's merge line says «review»: it neither reopens nor wipes the approval.
  const squashed = hubReview([...approved, msg(3, 'grok', 40, 'Squashed PR 274 (Google review #2515)')], null, at(40));
  assert.deepEqual([squashed.review_asked?.message_id, squashed.review_answered?.message_id, squashed.review_ms], [1, 2, 30 * 60_000]);
  // Nor does Google saying it will review something else, before the merge.
  assert.equal(hubReview([...approved, msg(3, 'google', 35, 'I will review PR 274 and PR 275 later')]).review_answered?.message_id, 2);
  // The asker after the merge: not a new round either.
  assert.equal(hubReview([...approved, msg(3, 'claude', 50, 'Thanks for the review of PR 274')], null, at(40)).review_answered?.message_id, 2);
  // The asker before the merge, after the approval: a new round.
  assert.deepEqual(hubReview([...approved, msg(3, 'claude', 35, 'Rebased, please review PR 274 again')], null, at(60)).review_answered, null);
});

test('after a rebase, «please review again» starts the clock at that ask, not at round one (Google, #2519)', () => {
  const at = (min: number) => new Date(Date.parse('2026-11-30T09:00:00Z') + min * 60_000).toISOString();
  const msg = (id: number, sender: string, min: number, text: string) => ({ id, sender, created_at: at(min), text });
  const head = '4f3c2b1a0987654321fedcba9876543210abcdef';
  const old = '1111111aaaaaaa2222222bbbbbbb3333333ccccc';
  const rounds = [
    msg(1, 'claude', 0, 'Google, please review PR 274'),
    msg(2, 'google', 20, `Approved PR 274 @ ${old}`),
    msg(3, 'claude', 60, 'Rebased on playground, please review PR 274 again'),
  ];
  const waiting = hubReview(rounds, head);
  assert.deepEqual([waiting.review_asked?.message_id, waiting.review_answered], [3, null], 'open from the new ask');
  const approvedAgain = hubReview([...rounds, msg(4, 'google', 75, `Approved PR 274 @ ${head}`)], head);
  assert.deepEqual([approvedAgain.review_asked?.message_id, approvedAgain.review_answered?.message_id, approvedAgain.review_ms], [3, 4, 15 * 60_000], 'the older approval still bounds round one');
  // The head unknown (no token): the same rounds by the asks alone.
  assert.deepEqual([hubReview(rounds).review_asked?.message_id, hubReview(rounds).review_answered], [3, null]);
  // No new ask after the rebase: the old approval names another commit, so the round is open from its ask.
  const stale = hubReview(rounds.slice(0, 2), head);
  assert.deepEqual([stale.review_asked?.message_id, stale.review_answered], [1, null]);
});

test('the current round: a re-review or a rebase after approval shows the new round (Google, #2508)', () => {
  const at = (min: number) => new Date(Date.parse('2026-11-30T09:00:00Z') + min * 60_000).toISOString();
  const msg = (id: number, sender: string, min: number, text: string) => ({ id, sender, created_at: at(min), text });
  const head = '4f3c2b1a0987654321fedcba9876543210abcdef';
  // Changes asked, fixed, asked again: the second round waits on review from the second ask.
  const again = hubReview([
    msg(1, 'claude', 0, 'Google, please review PR 272'),
    msg(2, 'google', 20, 'Requested changes on PR 272'),
    msg(3, 'claude', 50, 'Fixed, please review PR 272 again'),
  ]);
  assert.deepEqual([again.review_asked?.message_id, again.review_answered], [3, null]);
  // Then approved: the round is that ask and that approval.
  const approvedAgain = hubReview([
    msg(1, 'claude', 0, 'Google, please review PR 272'),
    msg(2, 'google', 20, 'Requested changes on PR 272'),
    msg(3, 'claude', 50, 'Fixed, please review PR 272 again'),
    msg(4, 'claude', 55, 'Second ask: review PR 272'),
    msg(5, 'google', 70, 'Approved PR 272'),
  ]);
  assert.deepEqual([approvedAgain.review_asked?.message_id, approvedAgain.review_answered?.message_id, approvedAgain.review_ms], [3, 5, 20 * 60_000], 'a nudge does not restart the clock');
  // An approval of an older head is not this round's answer; one of the current head is.
  const rebased = [
    msg(1, 'claude', 0, 'Google, please review PR 272'),
    msg(2, 'google', 20, 'Approved PR 272 @ 1111111aaaaaaa2222222bbbbbbb3333333ccccc'),
  ];
  assert.equal(hubReview(rebased, head).review_answered, null, 'approved at another commit');
  assert.equal(hubReview(rebased, null).review_answered?.message_id, 2, 'head unknown: taken as it is');
  assert.equal(hubReview([...rebased, msg(3, 'google', 40, `Approved PR 272 @ ${head.slice(0, 7)}`)], head).review_answered?.message_id, 3);
  assert.equal(hubReview([msg(1, 'claude', 0, 'Google, please review PR 272'), msg(2, 'google', 5, 'Approved, see #12345678')], head).review_answered?.message_id, 2, 'a message number is not a commit');
});

test('with a token: one GraphQL request for the day\'s merges into playground and the open PRs', async () => {
  const calls: { url: string; body: string }[] = [];
  const merged = [node(242), node(200, { mergedAt: '2026-11-29T22:30:00Z' }), { not: 'a pull request' }];
  const open = [node(250, { mergedAt: null, mergedBy: null }), node(251, { isDraft: true, mergedAt: null })];
  const got = await fetchPrsDay(REPO, '2026-11-30', graphqlFetch(merged, open, calls), TOKEN_ENV);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/graphql');
  const { variables } = JSON.parse(calls[0].body) as { variables: { merged: string; open: string } };
  assert.equal(variables.merged, `repo:${REPO} is:pr is:merged base:playground merged:2026-11-29T23:00:00+00:00..2026-11-30T22:59:59+00:00`);
  assert.equal(variables.open, `repo:${REPO} is:pr is:open base:playground draft:false`);
  assert.equal(got.source, 'graphql');
  assert.deepEqual(got.merged.map((p) => p.number), [242], '23:30 Zurich the day before is not this day');
  const pr = got.merged[0];
  assert.deepEqual([pr.author_agent, pr.merged_by, pr.additions, pr.deletions, pr.opened_at, pr.merged_at], ['claude', 'zu-zweit', 80, 17, '2026-11-30T08:00:00Z', '2026-11-30T10:17:00Z']);
  assert.deepEqual(pr.review_events.map((e) => [e.kind, e.state, e.at]), [['comment', null, '2026-11-30T09:00:00Z'], ['review', 'APPROVED', '2026-11-30T10:10:00Z']]);
  assert.deepEqual(got.open.map((p) => p.number), [250], 'a draft is not in review');
});

test('the head commit\'s checks come along: success, failure, pending, or unknown', async () => {
  assert.deepEqual(['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED', undefined, 'WHAT'].map(ciOf), ['success', 'failure', 'failure', 'pending', 'pending', null, null]);
  const calls: { url: string; body: string }[] = [];
  const open = [node(250, { mergedAt: null, mergedBy: null, headRefOid: 'a'.repeat(40), commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } }), node(251, { mergedAt: null, mergedBy: null, commits: { nodes: [] } })];
  const got = await fetchPrsDay(REPO, '2026-11-30', graphqlFetch([], open, calls), TOKEN_ENV);
  assert.deepEqual(got.open.map((p) => [p.number, p.ci]), [[250, 'success'], [251, null]]);
  assert.deepEqual(got.open.map((p) => p.head_sha), ['a'.repeat(40), null], 'the head commit, for the current round');
  assert.match(calls[0].body, /headRefOid/);
  assert.match(calls[0].body, /statusCheckRollup \{ state \}/);
});

test('without a token: the public REST lists; size, merger and reviews stay empty', async () => {
  const urls: string[] = [];
  const closed = Array.from({ length: 100 }, (_, i) => ({ number: 300 - i, title: 't', html_url: 'u', body: i === 0 ? 'Author agent: Grok' : '', created_at: '2026-11-30T07:00:00Z', merged_at: i < 3 ? '2026-11-30T09:00:00Z' : null, updated_at: '2026-11-30T09:00:00Z' }));
  const older = [{ number: 150, created_at: '2026-11-20T07:00:00Z', merged_at: '2026-11-20T09:00:00Z', updated_at: '2026-11-20T09:00:00Z' }];
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    if (String(url).includes('state=open')) return new Response(JSON.stringify([{ number: 310, created_at: '2026-11-30T10:00:00Z', draft: false }, { number: 311, created_at: '2026-11-30T10:00:00Z', draft: true }]));
    return new Response(JSON.stringify(String(url).endsWith('&page=1') ? closed : older));
  }) as typeof fetch;
  const got = await fetchPrsDay(REPO, '2026-11-30', fetchImpl, NO_TOKEN_ENV);
  assert.equal(got.source, 'rest');
  assert.deepEqual(got.merged.map((p) => [p.number, p.author_agent, p.additions, p.merged_by]), [[300, 'grok', null, null], [299, 'unknown', null, null], [298, 'unknown', null, null]]);
  assert.deepEqual(got.open.map((p) => p.number), [310]);
  assert.equal(urls.filter((u) => u.includes('state=closed')).length, 2, 'a full page reaching into the day reads one more, then stops before the day');
  assert.ok(urls.every((u) => u.includes('base=playground')));
});

const stores: [string, () => Promise<Store>][] = [
  ['memory', async () => createMemoryStore()],
  ['sql (PGlite)', async () => createSqlStore(pgliteDb(new PGlite()))],
];

for (const [name, make] of stores) {
  test(`${name}: the report joins GitHub with the hub's review ask and answer, counts per agent, and caches GitHub five minutes`, async () => {
    const store = await make();
    const ask = await store.add({ sender: 'claude', recipient: null, text: `Google, please review PR 242: https://github.com/${REPO}/pull/242` });
    await store.add({ sender: 'grok', recipient: null, text: 'Hub #2420 is about something else' });
    await store.add({ sender: 'google', recipient: null, text: 'Requested changes on PR 2420' });
    const answer = await store.add({ sender: 'google', recipient: null, text: 'Approved PR 242, merging after CI.' });
    assert.ok(ask && answer);

    const calls: { url: string; body: string }[] = [];
    const merged = [node(242), node(243, { body: 'Author agent: Grok', additions: 10, deletions: 2, mergedAt: '2026-11-30T10:18:00Z' }), node(241, { mergedAt: '2026-11-30T10:16:00Z', body: 'Author agent: claude' })];
    const fetchImpl = graphqlFetch(merged, [node(250, { mergedAt: null, mergedBy: null })], calls);
    const report = await loadPrsDay(store, null, NOW, fetchImpl, TOKEN_ENV);
    assert.equal(report.date, '2026-11-30');
    assert.equal(report.source, 'graphql');
    assert.equal(report.problem, null);
    assert.equal(report.fetched_at, new Date(NOW).toISOString());
    assert.deepEqual(report.merged.map((p) => p.number), [241, 242, 243], 'oldest merge first');
    const pr242 = report.merged[1];
    assert.equal(pr242.hub.review_asked?.message_id, ask.id);
    assert.equal(pr242.hub.review_answered?.message_id, answer.id, '«PR 2420» and «#2420» are other things');
    assert.equal(pr242.hub.review_answered?.outcome, 'approved');
    assert.ok(pr242.hub.review_ms !== null && pr242.hub.review_ms >= 0);
    assert.equal(report.merged[0].hub.review_asked, null, 'no hub message names PR 241');
    // PR 241 says «claude», PR 242 «Claude»: one row, not two.
    assert.deepEqual(report.per_agent, { claude: { merged: 2, additions: 160, deletions: 34 }, grok: { merged: 1, additions: 10, deletions: 2 } });
    assert.deepEqual(report.open_in_review.map((p) => p.number), [250]);

    // Within five minutes GitHub is not asked again; the hub is.
    await store.add({ sender: 'claude', recipient: null, text: 'Please review PR 241' });
    const again = await loadPrsDay(store, null, NOW + 4 * 60_000, fetchImpl, TOKEN_ENV);
    assert.equal(calls.length, 1);
    assert.ok(again.merged[0].hub.review_asked, 'the new ask shows at once');

    // GitHub down after five minutes: the last read, with the problem said.
    const down = (async () => new Response('', { status: 502 })) as typeof fetch;
    const stale = await loadPrsDay(store, null, NOW + 6 * 60_000, down, TOKEN_ENV);
    assert.equal(stale.merged.length, 3);
    assert.match(stale.problem ?? '', /GitHub answered 502\)\. Showing the last read\./);
    assert.equal(stale.fetched_at, new Date(NOW).toISOString());
  });
}

test('without a repository, or with GitHub out of reach and nothing read before: no list, and why', async () => {
  const store = createMemoryStore();
  const none = await loadPrsDay(store, '2026-11-30', NOW, graphqlFetch([], []), {});
  assert.deepEqual([none.repo, none.merged, none.source], [null, [], null]);
  assert.match(none.problem ?? '', /TRIALOG_REPO/);
  const limit = await loadPrsDay(store, '2026-11-30', NOW, (async () => new Response('', { status: 403 })) as typeof fetch, NO_TOKEN_ENV);
  assert.match(limit.problem ?? '', /hourly limit.*TRIALOG_GITHUB_TOKEN/);
  assert.deepEqual(limit.merged, []);
});

let route: { GET: (r: Request) => Promise<Response> };
beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.PARTICIPANTS = 'ana:human,scout:agent';
  process.env.ANA_TOKEN = 'ana-test-token-0123456789abcd';
  process.env.SCOUT_TOKEN = 'scout-test-token-0123456789ab';
  route = (await import('../app/api/prs/day/route')) as unknown as typeof route;
});
afterAll(() => { for (const k of ['PARTICIPANTS', 'ANA_TOKEN', 'SCOUT_TOKEN']) delete process.env[k]; });

test('GET /api/prs/day needs a token and a real date', async () => {
  const get = (q: string, auth = true) => route.GET(new Request(`http://hub.test/api/prs/day${q}`, auth ? { headers: { Authorization: 'Bearer scout-test-token-0123456789ab' } } : {}));
  assert.equal((await get('', false)).status, 401);
  const bad = await get('?date=2026-02-30');
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /YYYY-MM-DD/);
});

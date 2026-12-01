// «What waits on you» (#1462–#1464): what goes on the list, in which order, and the button.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { blockingRank, forYou, forYouPushText, waitMessage } from '../lib/for-you';
import { ForYouList, castVote, forYouLabel, newWaits, objectReason, withoutItem } from '../app/for-you';
import type { RoadmapItem } from '../lib/roadmap';

const people = [
  { name: 'david', kind: 'human', label: 'David', color: 'blue' },
  { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' },
  { name: 'grok', kind: 'agent', label: 'Grok', color: 'orange' },
] as never;
const card = (id: string, over: Partial<RoadmapItem>): RoadmapItem => ({ id, column: 'next', position: 0, title: `T ${id}`, note: '', owner: null, updated_by: 'claude', updated_at: '2026-11-28T10:00:00.000Z', progress: null, status: '', progress_at: null, description: '', attachments: [], reviewer: null, raised_by: null, moved_by: null, moved_at: null, entered_next_at: null, brain: '', costs: [], ...over });
const decision = (message_id: number, positions: { participant: string; stance: string }[], created_at: string, agreed_at: string | null = null) =>
  ({ decision: { id: `d${message_id}`, message_id, prompt: '@david Ship v0.4?', creator: 'grok', positions, agreed_at, created_at }, recipient: null, room: 'main' }) as never;

const base = {
  participants: people,
  decisions: [
    decision(10, [{ participant: 'grok', stance: 'agree' }], '2026-11-28T09:00:00.000Z'),
    decision(11, [{ participant: 'david', stance: 'agree' }], '2026-11-28T09:30:00.000Z'),
    decision(12, [], '2026-11-28T08:00:00.000Z', '2026-11-28T08:05:00.000Z'),
  ],
  roadmap: [
    card('rm_wait0000', { note: '⛔ WAITING ON DAVID: API key in Vercel', updated_at: '2026-11-28T11:00:00.000Z' }),
    card('rm_done0000', { note: '⛔ WAITING ON DAVID: merge PR 140', updated_at: '2026-11-28T07:00:00.000Z' }),
    card('rm_fine0000', { note: 'in review' }),
  ],
  flights: [
    { participant: 'grok', state: 'waiting', text: 'David: merge PR 160', since: '2026-11-28T10:30:00.000Z', updated_at: '2026-11-28T10:30:00.000Z', last_message_at: null },
    { participant: 'claude', state: 'working', text: 'building', since: '2026-11-28T10:00:00.000Z', updated_at: '2026-11-28T10:00:00.000Z', last_message_at: null },
  ] as never,
  merged: new Set([140]),
  repo: 'zu-dritt/trialog',
  now: Date.parse('2026-11-28T12:00:00.000Z'),
};

test('the list: unanswered decisions, cards and agents waiting on you, blocking first; settled ones left out', () => {
  const items = forYou({ ...base, me: 'david' });
  assert.deepEqual(items.map((i) => [i.kind, i.text]), [
    ['decision', 'Agree or Object: Ship v0.4?'],
    ['flight', 'Grok waits: merge PR 160'],
    ['card', 'Card: T rm_wait0000 (⛔ WAITING ON DAVID: API key in Vercel)'],
  ]);
  assert.deepEqual(items[0].message, { id: 10, room: 'main' }, 'a decision jumps to its message');
  assert.equal(items[2].href, '/roadmap#rm_wait0000');
});

test('a closed decision leaves the list and the morning push (hub #2178, #2180)', () => {
  const open = decision(13, [{ participant: 'grok', stance: 'agree' }], '2026-11-28T07:30:00.000Z');
  const closed = { ...(open as { decision: object }), decision: { ...(open as { decision: object }).decision, closed_at: '2026-11-28T11:30:00.000Z', closed_by: 'grok', close_outcome: 'dropped' } } as never;
  const withOpen = forYou({ ...base, me: 'david', decisions: [...base.decisions, open] });
  const withClosed = forYou({ ...base, me: 'david', decisions: [...base.decisions, closed] });
  assert.equal(withOpen.filter((i) => i.kind === 'decision').length, 2);
  assert.equal(withClosed.filter((i) => i.kind === 'decision').length, 1);
  assert.equal(withClosed.some((i) => i.decision?.id === 'd13'), false);
  assert.equal(forYouPushText(withClosed), forYouPushText(forYou({ ...base, me: 'david' })));
});

test('an agent sees only the decisions it hasn\'t answered', () => {
  const items = forYou({ ...base, me: 'claude' });
  assert.deepEqual(items.map((i) => i.kind), ['decision', 'decision']);
});

test('the list in the header', () => {
  assert.equal(forYouLabel(3), '⛔ 3 for you');
  const html = renderToStaticMarkup(<ForYouList items={forYou({ ...base, me: 'david' })} onMessage={() => {}} />);
  assert.match(html, /data-kind="decision"[^]*<button/);
  assert.match(html, /href="\/roadmap#rm_wait0000" target="trialog-roadmap"/);
});

test('each item keeps its key between polls: the decision, the card or the agent', () => {
  assert.deepEqual(forYou({ ...base, me: 'david' }).map((i) => i.key), ['decision-d10', 'flight-grok', 'card-rm_wait0000']);
});

// Blocking items first (roadmap card rm_b77a0670e5dfe175): decisions, then PRs waiting on you, then the rest.
test('blocking first: decisions, then waits and cards that name a PR, then the rest, then agents gone quiet; oldest first within each', () => {
  const at = (h: number) => `2026-11-28T0${h}:00:00.000Z`;
  const items = forYou({
    ...base,
    me: 'david',
    // The newest decision still comes before the oldest wait.
    decisions: [decision(20, [], at(9))],
    roadmap: [
      card('rm_key00000', { note: '⛔ WAITING ON DAVID: API key in Vercel', updated_at: at(1) }),
      card('rm_pr000000', { note: '⛔ WAITING ON DAVID: merge PR 171', updated_at: at(5) }),
    ],
    flights: [
      { participant: 'grok', state: 'waiting', text: 'David: say which colour', since: at(2), updated_at: at(2), last_message_at: null },
      { participant: 'claude', state: 'waiting', text: 'David: review https://github.com/zu-dritt/other/pull/36', since: at(4), updated_at: at(4), last_message_at: null },
    ] as never,
    messages: [{ id: 50, sender: 'david', recipient: 'grok', text: 'grok, are you there?', room: 'main', created_at: at(0) }],
    now: Date.parse('2026-11-28T10:00:00.000Z'),
  });
  assert.deepEqual(items.map((i) => i.key), [
    'decision-d20',
    'flight-claude', 'card-rm_pr000000',
    'card-rm_key00000', 'flight-grok',
    'silent-grok',
  ]);
  assert.deepEqual(items.map(blockingRank), [0, 1, 1, 2, 2, 3]);
});

test('what counts as naming a PR', () => {
  const rank = (text: string) => blockingRank({ kind: 'flight', text });
  for (const text of ['merge PR 160', 'review pull request #12', 'other-app PR 36', 'https://github.com/zu-dritt/trialog/pull/9', 'pr 7 please']) assert.equal(rank(text), 1, text);
  for (const text of ['API key in Vercel', 'Apr 30 release', 'PRs today', 'the PR is ready', 'build 216']) assert.equal(rank(text), 2, text);
  assert.equal(blockingRank({ kind: 'decision', text: 'about PR 5' }), 0);
  assert.equal(blockingRank({ kind: 'silent', text: 'silent since PR 5' }), 3);
});

test('the morning push: the count and the first item, cut for a lock screen', () => {
  const items = forYou({ ...base, me: 'david' });
  assert.equal(forYouPushText(items), '⛔ 3 for you. First: Agree or Object: Ship v0.4?');
  assert.equal(forYouPushText(items.slice(1, 2)), '⛔ 1 for you: Grok waits: merge PR 160');
  const long = forYouPushText([{ ...items[0], text: 'x'.repeat(300) }]);
  assert.ok([...long].length < 140 && long.endsWith('…'));
});

test('the sound rings only for a wait that is new since the last poll, never for what was there on load', () => {
  const items = forYou({ ...base, me: 'david' });
  assert.equal(newWaits(null, items), 0, 'the first poll is what was already there');
  const seen = new Set(items.slice(0, 2).map((i) => i.key));
  assert.equal(newWaits(seen, items), 1, 'the card that joined');
  assert.equal(newWaits(new Set(items.map((i) => i.key)), items.slice(1)), 0, 'one went away: quiet');
});

// Answer in place (roadmap card «iPhone «Needs me» home»): Agree, or Object… with a one-line reason.
test('a decision carries its card id, so it can be answered in place', () => {
  const items = forYou({ ...base, me: 'david' });
  assert.deepEqual(items[0].decision, { id: 'd10' });
  assert.equal(items.find((i) => i.kind !== 'decision')?.decision, undefined);
});

test('with onVote, each decision gets Agree and Object…; other items don\'t', () => {
  const items = forYou({ ...base, me: 'david' });
  const html = renderToStaticMarkup(<ForYouList items={items} onMessage={() => {}} onVote={async () => {}} />);
  assert.equal(html.match(/data-agree="d10"/g)?.length, 1);
  assert.equal(html.match(/data-object="d10"/g)?.length, 1);
  assert.match(html, />Agree<\/button>/);
  assert.match(html, />Object…<\/button>/);
  assert.equal(html.match(/data-agree=/g)?.length, 1, 'only the one decision');
  // Phone-first: rows and buttons are at least 44 px on a narrow screen.
  assert.match(html, /data-agree="d10"[^>]*max-sm:min-h-11/);
  const without = renderToStaticMarkup(<ForYouList items={items} onMessage={() => {}} />);
  assert.doesNotMatch(without, /data-agree|data-object/, 'no buttons without a way to vote');
});

test('Object… opens a one-line reason field; Object stays off until there is a reason', () => {
  const items = forYou({ ...base, me: 'david' });
  const html = renderToStaticMarkup(<ForYouList items={items} onMessage={() => {}} onVote={async () => {}} objecting="decision-d10" />);
  assert.match(html, /data-object-form="d10"/);
  assert.match(html, /<input type="text"[^>]*aria-label="Why you object, in one line"[^>]*maxLength="200"/);
  assert.match(html, /<button type="submit" disabled=""[^>]*>Object<\/button>/);
  assert.match(html, />Cancel<\/button>/);
  assert.doesNotMatch(html, /data-agree="d10"/, 'the field takes the place of the buttons');
});

test('the reason is one line, trimmed, at most 200 characters; blank is none', () => {
  assert.equal(objectReason('  too\n early,\tship  after the bake-off '), 'too early, ship after the bake-off');
  assert.equal(objectReason('   \n '), null);
  assert.equal([...objectReason('x'.repeat(300))!].length, 200);
});

test('a vote is the decision card\'s PUT, and the item leaves the list', async () => {
  const calls: [string, RequestInit | undefined][] = [];
  const api = async (path: string, init?: RequestInit) => { calls.push([path, init]); return new Response('{}'); };
  await castVote(api)('decision_ab12', 'object', 'too early');
  await castVote(api)('decision_cd34', 'agree', null);
  assert.deepEqual(calls.map(([p, i]) => [p, i?.method, JSON.parse(String(i?.body))]), [
    ['/api/decisions/decision_ab12', 'PUT', { stance: 'object', note: 'too early' }],
    ['/api/decisions/decision_cd34', 'PUT', { stance: 'agree', note: null }],
  ]);
  const items = forYou({ ...base, me: 'david' });
  assert.deepEqual(withoutItem(items, 'decision-d10').map((i) => i.kind), ['flight', 'card']);
});

test('a refused vote throws with the server\'s message, so the list can show it', async () => {
  const api = async () => { throw new Error('An agent cannot Agree on a decision addressed to a human.'); };
  await assert.rejects(castVote(api)('decision_ab12', 'agree', null), /cannot Agree/);
});

test('a decision addressed to you says so (it paged you as «needs you»); one to everyone does not', () => {
  const toDavid = { ...(decision(40, [], '2026-11-28T09:00:00.000Z') as object), recipient: 'david' } as never;
  const items = forYou({ ...base, me: 'david', decisions: [toDavid, decision(41, [], '2026-11-28T09:10:00.000Z')] });
  assert.deepEqual(items.filter((i) => i.kind === 'decision').map((i) => i.decision), [{ id: 'd40', to_you: true }, { id: 'd41' }]);
});

// «Waiting on you» says who is waiting (card rm_2831adc7e68287dd): the agent, and its message about the wait.
test('a wait names its agent and points at its message about it, preferring one to you', () => {
  const at = (min: number) => new Date(Date.parse('2026-11-28T10:30:00.000Z') + min * 60_000).toISOString();
  const msg = (id: number, sender: string, min: number, text: string, recipient: string | null = null) => ({ id, sender, recipient, text, room: 'workshop', created_at: at(min) });
  const david = { name: 'david', label: 'David' };
  const messages = [
    msg(1, 'grok', -30, 'David: an old ask, before this wait'),
    msg(2, 'grok', -5, 'Asking David for the team-scoped Vercel token'),
    msg(3, 'grok', 2, 'Working on the deploy notes meanwhile'),
    msg(4, 'claude', 3, 'David, a different agent'),
  ];
  assert.deepEqual(waitMessage(messages, 'grok', david, at(0)), { id: 2, room: 'workshop' }, 'the latest naming you wins over a later one that does not');
  assert.deepEqual(waitMessage([...messages, msg(5, 'grok', 4, 'token please', 'david')], 'grok', david, at(0)), { id: 5, room: 'workshop' }, 'addressed to you');
  assert.deepEqual(waitMessage(messages.slice(2, 3), 'grok', david, at(0)), { id: 3, room: 'workshop' }, 'none names you: the latest since the wait');
  assert.equal(waitMessage(messages.slice(0, 1), 'grok', david, at(0)), null, 'more than a quarter of an hour before the wait is about something else');
  assert.deepEqual(waitMessage([msg(7, 'grok', 1, 'Davidson asked'), msg(6, 'grok', 0, '@david please look')], 'grok', david, at(0)), { id: 6, room: 'workshop' }, '«Davidson» does not name David');

  const items = forYou({ ...base, me: 'david', messages: [msg(8, 'grok', 1, 'David: please merge PR 160 when green')] });
  const wait = items.find((i) => i.kind === 'flight');
  assert.equal(wait?.by, 'grok');
  assert.deepEqual(wait?.message, { id: 8, room: 'workshop' });
  assert.equal(forYou({ ...base, me: 'david' }).find((i) => i.kind === 'flight')?.message, undefined, 'no message: the wait opens its flight');
});

test('a wait that may be over is marked stale and goes below live items', () => {
  const at = (min: number) => new Date(base.now - min * 60_000).toISOString();
  const flights = [
    { participant: 'grok', state: 'waiting', text: 'David: token', since: at(70), updated_at: at(70), last_message_at: at(20) },
    { participant: 'claude', state: 'waiting', text: 'David: say which colour', since: at(10), updated_at: at(10), last_message_at: at(9) },
  ] as never;
  const items = forYou({ ...base, me: 'david', decisions: [], roadmap: [], flights });
  assert.deepEqual(items.map((i) => [i.key, i.stale ?? false]), [['flight-claude', false], ['flight-grok', true]], 'the older wait comes last: it may be over');
  assert.equal(blockingRank(items[1]), 3);
});

test('the hub\'s own list tags a wait that may be over', () => {
  const items = [
    { kind: 'flight', key: 'flight-grok', text: 'Grok waits: token', href: null, since: '2026-11-28T09:00:00.000Z', by: 'grok', stale: true },
    { kind: 'flight', key: 'flight-claude', text: 'Claude waits: colour', href: null, since: '2026-11-28T11:00:00.000Z', by: 'claude' },
  ] as never;
  const html = renderToStaticMarkup(<ForYouList items={items} onMessage={() => {}} />);
  assert.equal(html.match(/data-stale=""/g)?.length, 1);
  assert.match(html, /Grok waits: token<\/span><span data-stale="" class="[^"]*">· maybe stale<\/span>/);
});


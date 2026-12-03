// The loop and cost guard: the rules (lib/guard.ts), the store's recent activity on PGlite and in
// memory, the hub's notice (lib/guard-hub.ts) and wake-ups held back while it is tripped.
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import {
  DAY_MS, GUARD_DEFAULTS, GUARD_IN_A_ROW_REVIEW, GUARD_TZ, HOUR_MS, WORKSHOP_DEFAULTS, activitySince, budgetOf, chartStart, guardLimits, guardReviewLimit, guardTimeZone, guardReport, guardState, headsUpAt, headsUpGiven, headsUpText,
  hourBuckets, inARowLimitOf, noticeFor, noticeRecipient, pauseText, pausesToday, rowsForBudget, startOfDay, workshopLimits, workshopRoom, type ActivityRow, type GuardLimits,
} from '../lib/guard';
import { currentGuard, postGuardNotice } from '../lib/guard-hub';
import { parseParticipants } from '../lib/participants';
import { ACTIVITY_EXCERPT_CHARS, createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';
import { PAUSED_ERROR, createWakeup } from '../lib/webhook';

const ROSTER = parseParticipants('ana:human,scout:agent,quill:agent');
const LIMITS: GuardLimits = { perHour: 6, inARow: 4, perDay: 10 };
const NOW = Date.parse('2026-11-26T12:30:00Z');

/** Rows from a list of senders, one minute apart, the last one a minute before `end`. */
function rows(senders: string[], end = NOW, room = 'main'): ActivityRow[] {
  return senders.map((sender, i) => ({
    id: i + 1,
    sender,
    room,
    created_at: new Date(end - (senders.length - i) * 60_000).toISOString(),
    head: sender === 'hub' ? 'Welcome' : null,
  }));
}
const at = (id: number, sender: string, t: number, head: string | null = null, room = 'main', excerpt: string | null = null): ActivityRow =>
  ({ id, sender, room, created_at: new Date(t).toISOString(), head, excerpt });
/** `n` agent messages ending a minute before `end`, alternating scout and quill, each with `excerpt`. */
function agents(n: number, excerpt: string | null, startId = 1, end = NOW): ActivityRow[] {
  return Array.from({ length: n }, (_, i) => at(startId + i, i % 2 ? 'quill' : 'scout', end - (n - i) * 60_000, null, 'main', excerpt));
}

test('the limits come from GUARD_PER_HOUR, GUARD_IN_A_ROW and GUARD_PER_DAY; anything unusable is the default', () => {
  assert.deepEqual(guardLimits({}), GUARD_DEFAULTS);
  assert.deepEqual(GUARD_DEFAULTS, { perHour: 60, inARow: 12, perDay: 600 });
  assert.deepEqual(guardLimits({ GUARD_PER_HOUR: '30', GUARD_IN_A_ROW: ' 5 ', GUARD_PER_DAY: '1000' }), { perHour: 30, inARow: 5, perDay: 1000 });
  for (const bad of ['0', '-3', '2.5', 'ten', '', '1e3', '99999999']) {
    assert.deepEqual(guardLimits({ GUARD_PER_HOUR: bad, GUARD_IN_A_ROW: bad, GUARD_PER_DAY: bad }), GUARD_DEFAULTS, bad);
  }
  assert.equal(headsUpAt(GUARD_DEFAULTS), 480);
  assert.equal(headsUpAt(LIMITS), 8);
});

test('only agents count; the hub, humans and former participants do not', () => {
  const state = guardState(rows(['hub', 'scout', 'ana', 'quill', 'gone', 'scout']), ROSTER, LIMITS, NOW);
  assert.deepEqual(state, { hour: 3, inARow: 2, day: 3, tripped: null });
});

test('in a row: the count starts again at every human message, in every room', () => {
  assert.equal(guardState(rows(['scout', 'quill', 'scout']), ROSTER, LIMITS, NOW).tripped, null);
  assert.equal(guardState(rows(['scout', 'quill', 'scout', 'quill']), ROSTER, LIMITS, NOW).tripped, 'in-a-row');
  assert.equal(guardState(rows(['scout', 'quill', 'scout', 'quill', 'ana']), ROSTER, LIMITS, NOW).tripped, null, 'a human message lifts it');
  assert.equal(guardState(rows(['scout', 'quill', 'scout', 'quill', 'ana', 'scout', 'quill', 'scout', 'quill']), ROSTER, LIMITS, NOW).tripped, 'in-a-row', 'and it can trip again');
  assert.equal(guardState(rows(['scout', 'quill', 'hub', 'scout', 'quill']), ROSTER, LIMITS, NOW).inARow, 4, 'the hub is no human');
});

test('per hour: a rolling 60 minutes, lifted by a human message after the Nth agent message', () => {
  const limits = { ...LIMITS, inARow: 100 };
  const six = ['scout', 'quill', 'scout', 'quill', 'scout', 'quill'];
  assert.equal(guardState(rows(six.slice(0, 5)), ROSTER, limits, NOW).tripped, null);
  assert.equal(guardState(rows(six), ROSTER, limits, NOW).tripped, 'hour');
  assert.equal(guardState(rows([...six, 'ana']), ROSTER, limits, NOW).tripped, null, 'a human after the 6th');
  assert.equal(guardState(rows([...six, 'ana', 'scout', 'quill']), ROSTER, limits, NOW).tripped, null, 'for the rest of the window');
  assert.equal(guardState(rows(['scout', 'ana', 'quill', 'scout', 'quill', 'scout', 'quill']), ROSTER, limits, NOW).tripped, 'hour', 'a human before the 6th does not');
  // The same six, but more than an hour ago: they have left the window.
  const old = six.map((s, i) => at(i + 1, s, NOW - HOUR_MS - (10 - i) * 60_000));
  assert.deepEqual(guardState(old, ROSTER, limits, NOW), { hour: 0, inARow: 6, day: 6, tripped: null });
});

test('per day: today since midnight in Zurich, the same way (playground #2197)', () => {
  const limits = { perHour: 100, inARow: 100, perDay: 10 };
  // NOW is 13:30 in Zurich. Ten agent messages since midnight, one an hour from 01:00.
  const midnight = Date.parse('2026-11-25T23:00:00Z');
  const today = Array.from({ length: 10 }, (_, i) => at(i + 1, i % 2 ? 'quill' : 'scout', midnight + (i + 1) * HOUR_MS));
  assert.equal(guardState(today, ROSTER, limits, NOW).tripped, 'day');
  assert.equal(guardState([...today, at(11, 'ana', NOW - 60_000)], ROSTER, limits, NOW).tripped, null, 'a human after the 10th lifts it');
  // Yesterday's messages don't count, however recent: nine at 23:00–23:50 yesterday, one at 00:30.
  const lateYesterday = Array.from({ length: 9 }, (_, i) => at(i + 1, 'scout', midnight - HOUR_MS + i * 6 * 60_000));
  const night = [...lateYesterday, at(10, 'quill', midnight + 30 * 60_000)];
  assert.deepEqual(guardState(night, ROSTER, limits, midnight + HOUR_MS), { hour: 1, inARow: 10, day: 1, tripped: null });
});

test('a review or merge thread trips at 30; any other run still trips at 12 (hub #3086)', () => {
  const limits: GuardLimits = { perHour: 100, inARow: 12, perDay: 1000 };
  assert.equal(GUARD_IN_A_ROW_REVIEW, 30);
  assert.equal(guardReviewLimit({}), 30);
  assert.equal(guardReviewLimit({ GUARD_IN_A_ROW_REVIEW: ' 16 ' }), 16);
  for (const bad of ['0', '-3', '2.5', 'ten', '', '1e3', '99999999']) assert.equal(guardReviewLimit({ GUARD_IN_A_ROW_REVIEW: bad }), 30, bad);
  // The ordinary settings never read the review one, and a review setting does not move them.
  assert.deepEqual(guardLimits({ GUARD_IN_A_ROW_REVIEW: '16' }), GUARD_DEFAULTS);
  assert.equal(guardReviewLimit({ GUARD_IN_A_ROW: '4' }), 30);

  assert.equal(guardState(agents(11, 'ping'), ROSTER, limits, NOW).tripped, null);
  assert.equal(guardState(agents(12, 'ping'), ROSTER, limits, NOW).tripped, 'in-a-row', '12 still trips when the run is not a review');
  assert.equal(guardState(agents(12, 'preview the emergency plan'), ROSTER, limits, NOW).tripped, 'in-a-row', '«preview» and «emergency» are not a pull request');
  assert.equal(guardState(agents(12, 'see #8'), ROSTER, limits, NOW).tripped, 'in-a-row', 'a message number is not a pull request');

  // A pull request reference, on its own or beside review or merge. The words alone are not one.
  for (const text of [
    'please review PR 8', 'Approved PR #8 @ abc', 'PR 9', 'pr#8', 'pull request 242', 'Pull request #62',
    'merge PR 9', 'https://github.com/zu-dritt/trialog/pull/8', 'review https://github.com/zu-dritt/trialog/pull/8',
  ]) {
    assert.equal(guardState(agents(12, text), ROSTER, limits, NOW).tripped, null, text);
    assert.equal(guardState(agents(29, text), ROSTER, limits, NOW).tripped, null, text);
    assert.equal(guardState(agents(30, text), ROSTER, limits, NOW).tripped, 'in-a-row', text);
    assert.equal(inARowLimitOf(agents(12, text), ROSTER, limits, NOW), 30, text);
  }
  for (const text of [
    'the pull request', 'time to merge', 'merge it', 'merged', 'review', 'merge conflict again',
    'reviewed the plan', 'no pull request yet', 'I will review the logs', 'https://github.com/zu-dritt/trialog/issues/8',
    'https://github.com/zu-dritt/trialog/pulls',
  ]) {
    assert.equal(guardState(agents(12, text), ROSTER, limits, NOW).tripped, 'in-a-row', text);
    assert.equal(inARowLimitOf(agents(12, text), ROSTER, limits, NOW), 12, text);
  }

  // The last message inside the plain cap still counts. The next one does not.
  const atCap = [...agents(11, 'ping'), at(12, 'quill', NOW - 30_000, null, 'main', 'pull request 8')];
  assert.equal(guardState(atCap, ROSTER, limits, NOW).tripped, null);
  assert.equal(inARowLimitOf(atCap, ROSTER, limits, NOW), 30);
  const late = [...agents(12, 'ping'), at(13, 'scout', NOW - 30_000, null, 'main', 'I will review PR 9')];
  const lateState = guardState(late, ROSTER, limits, NOW);
  assert.deepEqual({ inARow: lateState.inARow, tripped: lateState.tripped }, { inARow: 13, tripped: 'in-a-row' });
  assert.equal(inARowLimitOf(late, ROSTER, limits, NOW), 12);
  const logs = [...agents(12, 'ping'), at(13, 'scout', NOW - 30_000, null, 'main', 'I will review the logs')];
  const logsState = guardState(logs, ROSTER, limits, NOW);
  assert.deepEqual({ inARow: logsState.inARow, tripped: logsState.tripped }, { inARow: 13, tripped: 'in-a-row' });
  // The window is the plain cap, whatever it is set to: a mention on the 5th of a cap of 4 does not count.
  const small = { ...limits, inARow: 4 };
  const inside = [...agents(3, 'ping'), at(4, 'quill', NOW - 30_000, null, 'main', 'PR 2')];
  assert.equal(inARowLimitOf(inside, ROSTER, small, NOW), 30);
  assert.equal(guardState(inside, ROSTER, small, NOW).tripped, null);
  const outside = [...agents(4, 'ping'), at(5, 'quill', NOW - 30_000, null, 'main', 'PR 2')];
  assert.equal(inARowLimitOf(outside, ROSTER, small, NOW), 4);
  assert.equal(guardState(outside, ROSTER, small, NOW).tripped, 'in-a-row');
  // One mention is enough: the replies in a review often don't repeat it.
  const mixed = [at(1, 'scout', NOW - 12 * 60_000, null, 'main', 'please review PR 3'), ...agents(11, 'ping', 2)];
  assert.equal(guardState(mixed, ROSTER, limits, NOW).tripped, null);
  assert.equal(inARowLimitOf(mixed, ROSTER, limits, NOW), 30);
  // The hub's own text is not an agent message, so it does not make the run a review.
  const hub = [at(1, 'hub', NOW - 13 * 60_000, 'Guard: heads-up', 'main', 'please review PR 1'), ...agents(12, 'ping', 2)];
  assert.equal(guardState(hub, ROSTER, limits, NOW).tripped, 'in-a-row');
  // A human message starts the count again, and the new run is judged on its own.
  const lifted = [
    ...agents(20, 'please review PR 3'),
    at(21, 'ana', NOW - 19 * 60_000),
    ...agents(12, 'ping', 22),
  ];
  assert.equal(guardState(lifted, ROSTER, limits, NOW).inARow, 12);
  assert.equal(guardState(lifted, ROSTER, limits, NOW).tripped, 'in-a-row');

  const sixteen = guardReviewLimit({ GUARD_IN_A_ROW_REVIEW: '16' });
  assert.equal(guardState(agents(15, 'merge PR 8'), ROSTER, limits, NOW, GUARD_TZ, sixteen).tripped, null);
  assert.equal(guardState(agents(16, 'merge PR 8'), ROSTER, limits, NOW, GUARD_TZ, sixteen).tripped, 'in-a-row');
  assert.equal(guardState(agents(12, 'ping'), ROSTER, limits, NOW, GUARD_TZ, sixteen).tripped, 'in-a-row', 'the override does not raise a run that is not a review');
  assert.equal(guardState(agents(12, 'merge it'), ROSTER, limits, NOW, GUARD_TZ, sixteen).tripped, 'in-a-row', '«merge» without a pull request stays at 12');
  assert.equal(pauseText('in-a-row', { ...limits, inARow: sixteen }), 'Guard: wake-ups paused, 16 agent messages in a row without a human. Write anything to continue.');

  const review = guardReport(agents(12, 'please review PR 8'), ROSTER, limits, NOW);
  assert.equal(review.inARowLimit, 30);
  assert.equal(review.tripped, null);
  assert.equal(review.limits.inARow, 12, 'the setting stays 12; the panel reads inARowLimit');
  const plain = guardReport(agents(12, 'ping'), ROSTER, limits, NOW);
  assert.equal(plain.inARowLimit, 12);
  assert.equal(plain.tripped, 'in-a-row');
  // Workshop still has no in-a-row limit, review thread or not.
  const shop = agents(40, 'please review PR 1').map((r) => ({ ...r, room: 'workshop' }));
  const shopLimits: GuardLimits = { perHour: 100, inARow: Number.POSITIVE_INFINITY, perDay: 1000 };
  assert.equal(guardState(shop, ROSTER, shopLimits, NOW).tripped, null);
  assert.equal(inARowLimitOf(shop, ROSTER, shopLimits, NOW), Number.POSITIVE_INFINITY);
});

test('the in-a-row limit is named first when several hold', () => {
  const ten = Array.from({ length: 10 }, (_, i) => (i % 2 ? 'quill' : 'scout'));
  assert.equal(guardState(rows(ten), ROSTER, LIMITS, NOW).tripped, 'in-a-row');
});

test('the notices: one when the guard trips, one heads-up at 80% of the day, and the texts', () => {
  const free = { hour: 3, inARow: 3, day: 7, tripped: null };
  assert.deepEqual(noticeFor(free, { hour: 4, inARow: 4, day: 8, tripped: 'in-a-row' }, LIMITS, false),
    { kind: 'pause', limit: 'in-a-row', text: pauseText('in-a-row', LIMITS) });
  assert.equal(noticeFor({ ...free, tripped: 'in-a-row' }, { hour: 5, inARow: 5, day: 9, tripped: 'in-a-row' }, LIMITS, false), null, 'already tripped: nothing more');
  assert.deepEqual(noticeFor(free, { hour: 4, inARow: 1, day: 8, tripped: null }, LIMITS, false), { kind: 'heads-up', text: headsUpText(8, LIMITS) });
  assert.equal(noticeFor(free, { hour: 4, inARow: 1, day: 8, tripped: null }, LIMITS, true), null, 'once a day');
  assert.equal(noticeFor({ ...free, day: 8 }, { hour: 4, inARow: 1, day: 9, tripped: null }, LIMITS, false), null, 'only when crossing');

  assert.equal(pauseText('in-a-row', GUARD_DEFAULTS), 'Guard: wake-ups paused, 12 agent messages in a row without a human. Write anything to continue.');
  assert.equal(pauseText('hour', GUARD_DEFAULTS), 'Guard: wake-ups paused, 60 agent messages in the last hour. Write anything to continue.');
  assert.equal(pauseText('day', GUARD_DEFAULTS), 'Guard: wake-ups paused, 600 agent messages today. Write anything to continue.');
  assert.equal(headsUpText(480, GUARD_DEFAULTS), 'Guard: heads-up: 480 of 600 agent messages today. Wake-ups pause at 600; a message from a human or midnight lets them go on.');

  assert.equal(noticeRecipient(ROSTER), 'ana');
  assert.equal(noticeRecipient(parseParticipants('ana:human,ben:human,scout:agent')), null, 'two humans: to everyone');
});

test('pauses and the heads-up are found among the hub messages of today', () => {
  const list = [
    at(1, 'hub', NOW - 25 * HOUR_MS, pauseText('hour', LIMITS)),
    at(2, 'hub', NOW - 3 * HOUR_MS, pauseText('in-a-row', LIMITS)),
    at(3, 'scout', NOW - 2 * HOUR_MS, null),
    at(4, 'hub', NOW - HOUR_MS, pauseText('day', LIMITS).slice(0, 40)),
    at(5, 'hub', NOW - HOUR_MS, 'Welcome to Trialog'),
  ];
  assert.equal(pausesToday(list, NOW), 2);
  assert.equal(headsUpGiven(list, NOW), false);
  assert.equal(headsUpGiven([...list, at(6, 'hub', NOW - 60_000, headsUpText(8, LIMITS).slice(0, 40))], NOW), true);
  assert.equal(headsUpGiven([at(6, 'hub', NOW - DAY_MS - 1, headsUpText(8, LIMITS))], NOW), false, 'an older one no longer counts');
  // NOW is 13:30 in Zurich: a pause and a heads-up at 23:30 yesterday are yesterday's.
  const lateYesterday = [at(7, 'hub', Date.parse('2026-11-25T22:30:00Z'), pauseText('day', LIMITS)), at(8, 'hub', Date.parse('2026-11-25T22:31:00Z'), headsUpText(8, LIMITS))];
  assert.equal(pausesToday(lateYesterday, NOW), 0);
  assert.equal(headsUpGiven(lateYesterday, NOW), false);
  assert.equal(pausesToday(lateYesterday, Date.parse('2026-11-25T22:59:00Z')), 1, 'until midnight');
});

test('the chart: 24 clock hours, the current one last, per agent', () => {
  assert.equal(chartStart(NOW), Date.parse('2026-11-25T13:00:00Z'));
  assert.equal(activitySince(NOW), NOW - DAY_MS, 'the store is read 24 hours back, for the in-a-row count');
  const list = [
    at(1, 'scout', Date.parse('2026-11-25T13:10:00Z')),
    at(2, 'scout', Date.parse('2026-11-25T12:59:00Z')), // before the first hour: left out
    at(3, 'quill', Date.parse('2026-11-26T12:05:00Z')),
    at(4, 'ana', Date.parse('2026-11-26T12:06:00Z')),
    at(5, 'scout', Date.parse('2026-11-26T12:20:00Z')),
  ];
  const hours = hourBuckets(list, ROSTER, NOW);
  assert.equal(hours.length, 24);
  assert.equal(hours[0].start, '2026-11-25T13:00:00.000Z');
  assert.equal(hours[23].start, '2026-11-26T12:00:00.000Z');
  assert.deepEqual(hours[0].bySender, { scout: 1, quill: 0 });
  assert.deepEqual(hours[23].bySender, { scout: 1, quill: 1 });
  assert.deepEqual(hours[5].bySender, { scout: 0, quill: 0 });

  const report = guardReport(list, ROSTER, LIMITS, NOW);
  assert.deepEqual(Object.keys(report), ['limits', 'inARowLimit', 'now', 'tripped', 'hours', 'pausesToday', 'workshop']);
  assert.equal(report.inARowLimit, LIMITS.inARow, 'no review in the run: the ordinary cap');
  assert.deepEqual(report.now, { hour: 2, inARow: 1, day: 2 }, 'the day is today in Zurich, not the 24 clock hours of the chart');
  assert.equal(report.tripped, null);
  assert.equal(report.pausesToday, 0);
});

// --- Workshop's own budget (playground #2102) ---------------------------------------------------

const SHOP: GuardLimits = { perHour: 8, inARow: Number.POSITIVE_INFINITY, perDay: 9 };

test('Workshop: its own limits from GUARD_WORKSHOP_PER_HOUR and GUARD_WORKSHOP_PER_DAY, no in-a-row limit, and its room', () => {
  assert.deepEqual(workshopLimits({}), WORKSHOP_DEFAULTS);
  assert.deepEqual(WORKSHOP_DEFAULTS, { perHour: 150, inARow: Number.POSITIVE_INFINITY, perDay: 1000 });
  assert.deepEqual(workshopLimits({ GUARD_WORKSHOP_PER_HOUR: '2000', GUARD_WORKSHOP_PER_DAY: ' 5000 ' }), { perHour: 2000, inARow: Number.POSITIVE_INFINITY, perDay: 5000 });
  for (const bad of ['0', '-1', 'lots', '']) assert.deepEqual(workshopLimits({ GUARD_WORKSHOP_PER_HOUR: bad, GUARD_WORKSHOP_PER_DAY: bad }), WORKSHOP_DEFAULTS, bad);
  // The main limits never read the Workshop settings, nor the other way round.
  assert.deepEqual(guardLimits({ GUARD_WORKSHOP_PER_HOUR: '5', GUARD_WORKSHOP_PER_DAY: '5' }), GUARD_DEFAULTS);
  assert.deepEqual(workshopLimits({ GUARD_PER_HOUR: '5', GUARD_PER_DAY: '5', GUARD_IN_A_ROW: '2' }), WORKSHOP_DEFAULTS);
  assert.equal(workshopRoom({}), 'workshop');
  assert.equal(workshopRoom({ GUARD_WORKSHOP_ROOM: 'lab' }), 'lab');
  assert.equal(workshopRoom({ GUARD_WORKSHOP_ROOM: 'Not A Room!' }), 'workshop');
  assert.equal(budgetOf('workshop'), 'workshop');
  assert.equal(budgetOf('main'), 'main');
  assert.equal(budgetOf('calm'), 'main');
  assert.equal(budgetOf('workshop', 'lab'), 'main');
});

test('Workshop: its agent messages count only toward its own budget, and a human anywhere counts in both', () => {
  const t = (i: number) => NOW - (30 - i) * 60_000;
  const list = [
    at(1, 'ana', t(1), null, 'main'),
    ...Array.from({ length: 20 }, (_, i) => at(2 + i, i % 2 ? 'quill' : 'scout', t(2 + i), null, 'workshop')),
    at(22, 'scout', t(22), null, 'main'),
    at(23, 'ana', t(23), null, 'workshop'),
    at(24, 'hub', t(24), 'Guard: wake-ups paused in Workshop, 8 agent', 'workshop'),
  ];
  const main = rowsForBudget(list, 'main', ROSTER);
  const shop = rowsForBudget(list, 'workshop', ROSTER);
  assert.deepEqual(main.map((r) => r.id), [1, 22, 23], 'main: its own agent message and both human ones, no Workshop agent or hub message');
  assert.deepEqual(shop.map((r) => r.id), [1, ...Array.from({ length: 20 }, (_, i) => 2 + i), 23, 24]);
  // 20 Workshop agent messages: far past the main in-a-row limit of 4, but they don't count there.
  assert.deepEqual(guardState(main, ROSTER, LIMITS, NOW), { hour: 1, inARow: 0, day: 1, tripped: null });
  // In Workshop, 20 in a row trip nothing in a row; the hour does (8), and the human at #23 lifted it.
  const shopState = guardState(shop, ROSTER, SHOP, NOW);
  assert.deepEqual([shopState.hour, shopState.day, shopState.tripped], [20, 20, null]);
  assert.equal(guardState(shop.filter((r) => r.id < 23), ROSTER, SHOP, NOW).tripped, 'hour');
  assert.equal(pausesToday(main, NOW), 0, 'a Workshop pause is not one of main\'s');
  assert.equal(pausesToday(shop, NOW), 1);
});

test('Workshop: its notices say so; the main ones read as before', () => {
  assert.equal(pauseText('hour', SHOP, 'workshop'), 'Guard: wake-ups paused in Workshop, 8 agent messages in Workshop in the last hour. Write anything to continue.');
  assert.equal(pauseText('day', SHOP, 'workshop'), 'Guard: wake-ups paused in Workshop, 9 agent messages in Workshop today. Write anything to continue.');
  assert.equal(pauseText('hour', LIMITS), pauseText('hour', LIMITS, 'main'));
  assert.match(pauseText('hour', LIMITS), /^Guard: wake-ups paused, 6 agent messages in the last hour\./);
  assert.match(headsUpText(8, SHOP, 'workshop'), /^Guard: heads-up in Workshop: 8 of 9 agent messages in Workshop/);
  assert.equal(headsUpAt(WORKSHOP_DEFAULTS), 800);
  // Both kinds are still found as the guard's own notices.
  const notices = [at(1, 'hub', NOW - 60_000, pauseText('hour', SHOP, 'workshop').slice(0, 40)), at(2, 'hub', NOW - 30_000, headsUpText(8, SHOP, 'workshop').slice(0, 40))];
  assert.equal(pausesToday(notices, NOW), 1);
  assert.equal(headsUpGiven(notices, NOW), true);
});

test('Workshop in the report: main as before, Workshop in short with no in-a-row limit', () => {
  const list = [at(1, 'scout', NOW - 120_000, null, 'workshop'), at(2, 'quill', NOW - 60_000, null, 'main')];
  const report = guardReport(list, ROSTER, LIMITS, NOW, { room: 'workshop', limits: SHOP });
  assert.deepEqual(report.now, { hour: 1, inARow: 1, day: 1 });
  assert.equal(report.hours.at(-1)?.bySender.scout, 0, 'the chart is main\'s');
  assert.equal(report.hours.at(-1)?.bySender.quill, 1);
  assert.deepEqual(report.workshop, { room: 'workshop', limits: { perHour: 8, inARow: null, perDay: 9 }, now: { hour: 1, inARow: 1, day: 1 }, tripped: null, pausesToday: 0 });
  assert.equal(JSON.parse(JSON.stringify(report)).workshop.limits.inARow, null);
});

// --- the store, the hub's notice and the wake-ups ----------------------------------------------

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}
const stores: [string, () => Promise<Store>][] = [
  ['sql (PGlite)', async () => createSqlStore(pgliteDb(new PGlite()))],
  ['memory', async () => createMemoryStore()],
];

for (const [name, make] of stores) {
  test(`${name}: recent activity lists every room in id order, with the start of the hub's texts only`, async () => {
    const store = await make();
    const since = Date.now() - 1000;
    await store.createRoom({ id: 'calm', name: 'Calm', created_by: 'ana' });
    await store.add({ sender: 'scout', recipient: null, text: 'one' });
    await store.add({ sender: 'ana', recipient: null, text: 'two', room: 'calm' });
    const list = await store.recentActivity(since);
    assert.deepEqual(list.map((r) => [r.sender, r.room, r.head === null ? null : 'text']), [['hub', 'main', 'text'], ['scout', 'main', null], ['ana', 'calm', null]]);
    assert.ok(list[0].head?.startsWith('**Welcome to Trialog.**'));
    assert.equal(list[0].head?.length, 40, 'only the start of the hub text, for its notices');
    assert.equal(list[1].excerpt, 'one');
    assert.equal(list[2].excerpt, 'two');
    assert.ok(list[0].excerpt?.startsWith('**Welcome to Trialog.**'));
    assert.ok((list[0].excerpt?.length ?? 0) <= ACTIVITY_EXCERPT_CHARS);
    assert.ok(list.every((r, i) => i === 0 || r.id > list[i - 1].id));
    assert.deepEqual(await store.recentActivity(Date.now() + 60_000), [], 'nothing from the future');
  });

  test(`${name}: twelve pings trip the guard, and a 13th message does not lift it`, async () => {
    const store = await make();
    const limits = { perHour: 100, inARow: 12, perDay: 1000 };
    const ctx = { roster: ROSTER, limits, reviewLimit: GUARD_IN_A_ROW_REVIEW };
    for (let i = 0; i < 12; i++) {
      const m = await store.add({ sender: i % 2 ? 'quill' : 'scout', recipient: null, text: 'ping' });
      assert.ok(m, 'posting is never refused');
    }
    const tripped = await currentGuard(store, ctx);
    assert.deepEqual({ inARow: tripped.inARow, tripped: tripped.tripped }, { inARow: 12, tripped: 'in-a-row' });

    // The reported case: a 13th «I will review the logs» used to reclassify the run and clear the pause.
    const logs = await store.add({ sender: 'scout', recipient: 'quill', text: 'I will review the logs' });
    assert.ok(logs, 'posting is never refused');
    const at13 = await currentGuard(store, ctx);
    assert.deepEqual({ inARow: at13.inARow, tripped: at13.tripped }, { inARow: 13, tripped: 'in-a-row' });

    // A pull-request mention past the plain cap does not raise it either, so wake-ups stay paused.
    const pr = await store.add({ sender: 'quill', recipient: 'scout', text: 'PR 9' });
    assert.ok(pr, 'posting is never refused');
    const later = await currentGuard(store, ctx);
    assert.deepEqual({ inARow: later.inARow, tripped: later.tripped }, { inARow: 14, tripped: 'in-a-row' });
    const rows = await store.recentActivity(Date.now() - DAY_MS);
    assert.equal(inARowLimitOf(rows, ROSTER, limits, Date.now()), 12);

    const sent: string[] = [];
    const wakeup = createWakeup({
      store, roster: ROSTER, sleep: async () => {}, debounceMs: 0, enforcePublicTarget: false,
      fallbackTargets: { scout: { url: 'https://scout.example/wake', secret: 'scout-secret-0123456789' } },
      fetch: (async (url: string) => { sent.push(url); return new Response(null, { status: 204 }); }) as unknown as typeof fetch,
      guard: async () => (await currentGuard(store, ctx)).tripped,
    });
    assert.equal((await wakeup.onMessage(pr!))?.status, 'paused');
    assert.deepEqual(sent, []);
  });

  test(`${name}: a review thread trips at its own cap, and a mention past the opening does not count`, async () => {
    const store = await make();
    const limits = { perHour: 100, inARow: 2, perDay: 100 };
    const ctx = { roster: ROSTER, limits, reviewLimit: 4 };
    await store.add({ sender: 'ana', recipient: null, text: 'go' });
    const posted = [];
    for (const text of ['please review PR 9', 'looking at the diff', 'the test failed', 'merged']) {
      const m = (await store.add({ sender: 'scout', recipient: null, text }))!;
      posted.push(await postGuardNotice(store, m, ctx));
    }
    assert.deepEqual(posted.slice(0, 3), [null, null, null], 'one «please review PR 9» holds the run to 4');
    assert.equal(posted[3]?.text, pauseText('in-a-row', { ...limits, inARow: 4 }));
    assert.equal((await currentGuard(store, ctx)).tripped, 'in-a-row');
    assert.equal((await currentGuard(store, ctx)).inARow, 4);

    // A human message starts again, and ordinary messages still trip at 2.
    await store.add({ sender: 'ana', recipient: null, text: 'next' });
    const hello = (await store.add({ sender: 'scout', recipient: null, text: 'hello' }))!;
    assert.equal(await postGuardNotice(store, hello, ctx), null);
    const again = (await store.add({ sender: 'quill', recipient: null, text: 'hello again' }))!;
    assert.equal((await postGuardNotice(store, again, ctx))?.text, pauseText('in-a-row', limits));

    // The opening is what counts. A review named only after it is an ordinary message.
    await store.add({ sender: 'ana', recipient: null, text: 'once more' });
    const hidden = (await store.add({ sender: 'scout', recipient: null, text: `${'x'.repeat(ACTIVITY_EXCERPT_CHARS)} please review PR 9` }))!;
    assert.equal((await postGuardNotice(store, hidden, { ...ctx, limits: { ...limits, inARow: 1 } }))?.text, pauseText('in-a-row', { ...limits, inARow: 1 }));
    await store.add({ sender: 'ana', recipient: null, text: 'and again' });
    const shown = (await store.add({ sender: 'scout', recipient: null, text: `please review PR 9 ${'x'.repeat(ACTIVITY_EXCERPT_CHARS)}` }))!;
    assert.equal(await postGuardNotice(store, shown, { ...ctx, limits: { ...limits, inARow: 1 } }), null);
    const rows = await store.recentActivity(Date.now() - DAY_MS);
    const scout = rows.filter((r) => r.sender === 'scout');
    assert.equal(scout.at(-1)?.excerpt?.startsWith('please review PR 9'), true);
    assert.equal(scout.at(-1)?.excerpt?.length, ACTIVITY_EXCERPT_CHARS);
    assert.equal(scout.at(-2)?.excerpt?.includes('review'), false);
    const report = guardReport(rows, ROSTER, { ...limits, inARow: 1 }, Date.now(), { room: 'workshop', limits: WORKSHOP_DEFAULTS }, GUARD_TZ, 30);
    assert.equal(report.inARowLimit, 30);
    assert.equal(report.tripped, null);
  });

  test(`${name}: the hub posts one notice when an agent message trips the guard, and wake-ups are held back`, async () => {
    const store = await make();
    const ctx = { roster: ROSTER, limits: LIMITS };
    await store.add({ sender: 'ana', recipient: null, text: 'go' });
    const posted = [];
    for (let i = 0; i < 4; i++) {
      const m = (await store.add({ sender: i % 2 ? 'quill' : 'scout', recipient: null, text: `ping ${i}` }))!;
      posted.push(await postGuardNotice(store, m, { ...ctx, now: Date.now() }));
    }
    assert.deepEqual(posted.slice(0, 3), [null, null, null]);
    const notice = posted[3];
    assert.ok(notice);
    assert.equal(notice.sender, 'hub');
    assert.equal(notice.recipient, 'ana');
    assert.equal(notice.text, pauseText('in-a-row', LIMITS));
    assert.equal((await currentGuard(store, ctx)).tripped, 'in-a-row');
    // A fifth agent message: still tripped, no second notice.
    const fifth = (await store.add({ sender: 'scout', recipient: null, text: 'ping 4' }))!;
    assert.equal(await postGuardNotice(store, fifth, ctx), null);

    // Wake-ups that come due now are closed as failed, with the reason, and never sent.
    const sent: string[] = [];
    const wakeup = createWakeup({
      store, roster: ROSTER, sleep: async () => {}, debounceMs: 0, enforcePublicTarget: false,
      fallbackTargets: { quill: { url: 'https://quill.example/wake', secret: 'quill-secret-0123456789' } },
      fetch: (async (url: string) => { sent.push(url); return new Response(null, { status: 204 }); }) as unknown as typeof fetch,
      guard: async () => (await currentGuard(store, ctx)).tripped,
    });
    const paused = await wakeup.onMessage(fifth);
    assert.equal(paused?.status, 'paused');
    assert.deepEqual(sent, []);
    assert.deepEqual((await store.listWakes([fifth.id])).map((d) => [d.participant, d.status, d.error]), [['quill', 'failed', PAUSED_ERROR]]);

    // A human message lifts the pause, and wakes the agents as always.
    const human = (await store.add({ sender: 'ana', recipient: null, text: 'carry on' }))!;
    assert.equal(await postGuardNotice(store, human, ctx), null);
    assert.equal((await currentGuard(store, ctx)).tripped, null);
    const woken = await wakeup.onMessage(human);
    assert.equal(woken?.status, 'delivered');
    assert.deepEqual(sent, ['https://quill.example/wake']);
    assert.deepEqual((await store.listWakes([fifth.id])).map((d) => d.status), ['failed'], 'the held-back one is not sent later');
  });

  test(`${name}: a heads-up once at 80% of the day, in the room of the message`, async () => {
    const store = await make();
    await store.createRoom({ id: 'fast', name: 'Fast', created_by: 'ana' });
    const ctx = { roster: ROSTER, limits: { perHour: 100, inARow: 100, perDay: 5 } }; // heads-up at 4
    const notices = [];
    for (let i = 0; i < 4; i++) {
      const m = (await store.add({ sender: 'scout', recipient: null, text: `n${i}`, room: 'fast' }))!;
      notices.push(await postGuardNotice(store, m, ctx));
    }
    assert.deepEqual(notices.slice(0, 3), [null, null, null]);
    assert.equal(notices[3]?.room, 'fast');
    assert.match(notices[3]?.text ?? '', /^Guard: heads-up: 4 of 5/);
    // A fifth message is the limit itself: the pause notice, not a second heads-up.
    const fifth = (await store.add({ sender: 'scout', recipient: null, text: 'n4', room: 'fast' }))!;
    assert.equal((await postGuardNotice(store, fifth, ctx))?.text, pauseText('day', ctx.limits));
    const report = guardReport(await store.recentActivity(activitySince(Date.now())), ROSTER, ctx.limits, Date.now());
    assert.equal(report.now.day, 5);
    assert.equal(report.tripped, 'day');
    assert.equal(report.pausesToday, 1);
  });

  test(`${name}: Workshop trips on its own budget, its notice goes in Workshop, and only its wake-ups are held back`, async () => {
    const store = await make();
    await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'ana' });
    const ctx = { roster: ROSTER, limits: LIMITS, workshop: { room: 'workshop', limits: { perHour: 6, inARow: Number.POSITIVE_INFINITY, perDay: 50 } } };
    await store.add({ sender: 'ana', recipient: null, text: 'go' });
    // Five Workshop agent messages: past main's in-a-row limit of 4, yet no notice and main stays open.
    const shop = [];
    for (let i = 0; i < 5; i++) {
      const m = (await store.add({ sender: i % 2 ? 'quill' : 'scout', recipient: null, text: `w${i}`, room: 'workshop' }))!;
      shop.push(m);
      assert.equal(await postGuardNotice(store, m, ctx), null, `Workshop message ${i}`);
    }
    assert.equal((await currentGuard(store, ctx)).tripped, null);
    assert.equal((await currentGuard(store, ctx)).inARow, 0, 'Workshop messages are not in main\'s row');
    assert.equal((await currentGuard(store, ctx, 'workshop')).hour, 5);
    // The sixth trips Workshop's hour: one notice, in Workshop.
    const sixth = (await store.add({ sender: 'scout', recipient: null, text: 'w5', room: 'workshop' }))!;
    const notice = await postGuardNotice(store, sixth, ctx);
    assert.equal(notice?.room, 'workshop');
    assert.equal(notice?.text, pauseText('hour', ctx.workshop.limits, 'workshop'));
    assert.equal((await currentGuard(store, ctx, 'workshop')).tripped, 'hour');
    assert.equal((await currentGuard(store, ctx)).tripped, null, 'main is not paused');

    // A Workshop message and a main message to quill: only the Workshop wake-up is held back.
    const sent: string[] = [];
    const wakeup = createWakeup({
      store, roster: ROSTER, sleep: async () => {}, debounceMs: 0, enforcePublicTarget: false,
      fallbackTargets: { quill: { url: 'https://quill.example/wake', secret: 'quill-secret-0123456789' } },
      fetch: (async (url: string) => { sent.push(url); return new Response(null, { status: 204 }); }) as unknown as typeof fetch,
      guard: async (budget) => (await currentGuard(store, ctx, budget)).tripped,
      budgetOf: (room) => (room === 'workshop' ? 'workshop' : 'main'),
    });
    const inShop = (await store.add({ sender: 'scout', recipient: 'quill', text: '@quill look', room: 'workshop' }))!;
    assert.equal((await wakeup.onMessage(inShop))?.status, 'paused');
    assert.deepEqual(sent, []);
    const inMain = (await store.add({ sender: 'scout', recipient: 'quill', text: '@quill look' }))!;
    assert.equal((await wakeup.onMessage(inMain))?.status, 'delivered');
    assert.deepEqual(sent, ['https://quill.example/wake']);
    assert.deepEqual((await store.listWakes([inShop.id, inMain.id])).map((d) => [d.message_id, d.status]), [[inShop.id, 'failed'], [inMain.id, 'delivered']]);

    // The report: main's numbers as before, Workshop's apart.
    const report = guardReport(await store.recentActivity(activitySince(Date.now())), ROSTER, LIMITS, Date.now(), { room: 'workshop', limits: ctx.workshop.limits });
    assert.equal(report.tripped, null);
    assert.equal(report.now.day, 1, 'main: only the one main agent message');
    assert.equal(report.workshop?.tripped, 'hour');
    assert.equal(report.workshop?.now.day, 7);
    assert.equal(report.workshop?.pausesToday, 1);
    assert.equal(report.pausesToday, 0);
  });

  test(`${name}: a main pause holds back main's wake-ups only; Workshop's still go`, async () => {
    const store = await make();
    await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'ana' });
    const ctx = { roster: ROSTER, limits: LIMITS, workshop: { room: 'workshop' } };
    await store.add({ sender: 'ana', recipient: null, text: 'go' });
    for (let i = 0; i < 4; i++) await store.add({ sender: 'scout', recipient: null, text: `m${i}` });
    assert.equal((await currentGuard(store, ctx)).tripped, 'in-a-row');
    assert.equal((await currentGuard(store, ctx, 'workshop')).tripped, null);
    const sent: string[] = [];
    const wakeup = createWakeup({
      store, roster: ROSTER, sleep: async () => {}, debounceMs: 0, enforcePublicTarget: false,
      fallbackTargets: { quill: { url: 'https://quill.example/wake', secret: 'quill-secret-0123456789' } },
      fetch: (async (url: string) => { sent.push(url); return new Response(null, { status: 204 }); }) as unknown as typeof fetch,
      guard: async (budget) => (await currentGuard(store, ctx, budget)).tripped,
      budgetOf: (room) => (room === 'workshop' ? 'workshop' : 'main'),
    });
    const inMain = (await store.add({ sender: 'scout', recipient: 'quill', text: '@quill look' }))!;
    assert.equal((await wakeup.onMessage(inMain))?.status, 'paused');
    const inShop = (await store.add({ sender: 'scout', recipient: 'quill', text: '@quill look', room: 'workshop' }))!;
    assert.equal((await wakeup.onMessage(inShop))?.status, 'delivered');
    assert.deepEqual(sent, ['https://quill.example/wake']);
  });
}

test('sql: the hub can post more than its welcome, and an old database loses the index that forbade it', async () => {
  const pg = new PGlite();
  await pg.exec(`CREATE TABLE messages (id BIGSERIAL PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT, text TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), pinned_at TIMESTAMPTZ);
    CREATE UNIQUE INDEX messages_one_welcome ON messages (sender) WHERE sender = 'hub';
    INSERT INTO messages (sender, text) VALUES ('hub', 'welcome');`);
  const store = createSqlStore(pgliteDb(pg));
  assert.ok(await store.add({ sender: 'hub', recipient: null, text: pauseText('hour', LIMITS) }));
  const indexes = (await pg.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename = 'messages'`)).rows.map((r) => r.indexname);
  assert.ok(!indexes.includes('messages_one_welcome'));
  assert.ok(indexes.includes('messages_created_at'));
  // Two cold starts at once on an empty database still give one welcome.
  const empty = new PGlite();
  await Promise.all([createSqlStore(pgliteDb(empty)).ensure(), createSqlStore(pgliteDb(empty)).ensure()]);
  assert.equal((await empty.query(`SELECT 1 FROM messages WHERE sender = 'hub'`)).rows.length, 1);
  await pg.close();
  await empty.close();
});

// --- the day starts at midnight in Zurich (playground #2197) ----------------------------------

afterEach(() => vi.useRealTimers());
const DAILY: GuardLimits = { perHour: 100, inARow: 100, perDay: 5 };
const SHOP_DAILY: GuardLimits = { perHour: 100, inARow: Number.POSITIVE_INFINITY, perDay: 5 };
const zurich = (local: string, offsetHours: 1 | 2) => Date.parse(`${local}Z`) - offsetHours * HOUR_MS;

test('the guard\'s day starts at midnight in Zurich: 23:59 and 00:01, winter and summer', () => {
  assert.equal(GUARD_TZ, 'Europe/Zurich');
  assert.equal(startOfDay(zurich('2026-11-29T23:59:00', 1)), zurich('2026-11-29T00:00:00', 1));
  assert.equal(startOfDay(zurich('2026-11-30T00:01:00', 1)), zurich('2026-11-30T00:00:00', 1));
  assert.equal(startOfDay(zurich('2026-11-30T00:00:00', 1)), zurich('2026-11-30T00:00:00', 1), 'midnight itself is the new day');
  assert.equal(startOfDay(zurich('2026-07-15T23:59:00', 2)), zurich('2026-07-15T00:00:00', 2));
  assert.equal(startOfDay(zurich('2026-07-16T00:01:00', 2)), zurich('2026-07-16T00:00:00', 2));
  assert.equal(startOfDay(Date.parse('2026-11-30T03:00:00Z'), 'America/New_York'), Date.parse('2026-11-29T05:00:00Z'), 'another zone: 22:00 the day before in New York');
});

test('the days the clocks change have 23 and 25 hours, and the day still starts at midnight', () => {
  // 29 March 2026: 02:00 becomes 03:00. Midnight was winter time, 23:59 is summer time.
  const springLate = zurich('2026-03-29T23:59:00', 2);
  assert.equal(startOfDay(springLate), zurich('2026-03-29T00:00:00', 1));
  assert.equal(springLate - startOfDay(springLate), 23 * HOUR_MS - 60_000);
  // 25 October 2026: 03:00 becomes 02:00 again. Midnight was summer time, 23:59 is winter time.
  const autumnLate = zurich('2026-10-25T23:59:00', 1);
  assert.equal(startOfDay(autumnLate), zurich('2026-10-25T00:00:00', 2));
  assert.equal(autumnLate - startOfDay(autumnLate), 25 * HOUR_MS - 60_000);
  assert.equal(activitySince(autumnLate), startOfDay(autumnLate), 'the store is read back to midnight, 25 hours ago');
  // A message at 00:30 that day still counts at 23:59, 24 h 29 min later.
  const early = at(1, 'scout', zurich('2026-10-25T00:30:00', 2));
  assert.equal(guardState([early], ROSTER, DAILY, autumnLate).day, 1);
  assert.equal(guardState([early], ROSTER, DAILY, zurich('2026-10-26T00:01:00', 1)).day, 0, 'and not after midnight');
});

test('a day pause at 23:59 is over at 00:01 without a human message, for main and Workshop', () => {
  const evening = (room: string) => Array.from({ length: 5 }, (_, i) => at(i + 1, i % 2 ? 'quill' : 'scout', zurich(`2026-11-29T23:0${i}:00`, 1), null, room));
  const beforeMidnight = zurich('2026-11-29T23:59:00', 1);
  const afterMidnight = zurich('2026-11-30T00:01:00', 1);
  assert.equal(guardState(evening('main'), ROSTER, DAILY, beforeMidnight).tripped, 'day');
  assert.deepEqual(guardState(evening('main'), ROSTER, DAILY, afterMidnight), { hour: 3, inARow: 5, day: 0, tripped: null }, 'the rolling hour and in a row still see them');
  const pause = at(6, 'hub', zurich('2026-11-29T23:04:30', 1), pauseText('day', SHOP_DAILY, 'workshop'), 'workshop');
  const shop = [...evening('workshop'), pause];
  const late = guardReport(shop, ROSTER, LIMITS, beforeMidnight, { room: 'workshop', limits: SHOP_DAILY });
  assert.deepEqual([late.workshop?.tripped, late.workshop?.now.day, late.workshop?.pausesToday], ['day', 5, 1]);
  const next = guardReport(shop, ROSTER, LIMITS, afterMidnight, { room: 'workshop', limits: SHOP_DAILY });
  assert.deepEqual([next.workshop?.tripped, next.workshop?.now.day, next.workshop?.pausesToday], [null, 0, 0], 'paused count in the same window');
});

test('GUARD_TZ names the zone; one this runtime doesn\'t know is Europe/Zurich', () => {
  assert.equal(guardTimeZone({}), 'Europe/Zurich');
  assert.equal(guardTimeZone({ GUARD_TZ: ' America/New_York ' }), 'America/New_York');
  for (const bad of ['', 'Mars/Base', '+01:00 or so']) assert.equal(guardTimeZone({ GUARD_TZ: bad }), 'Europe/Zurich', bad);
});

for (const [budget, room] of [['main', 'main'], ['workshop', 'workshop']] as const) {
  test(`memory, fake time: a ${budget} pause for the day limit ends at midnight, and wake-ups go on without a human message`, async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: zurich('2026-11-29T23:50:00', 1) });
    const store = createMemoryStore();
    if (room !== 'main') await store.createRoom({ id: room, name: 'Workshop', created_by: 'ana' });
    const ctx = { roster: ROSTER, limits: DAILY, workshop: { room: 'workshop', limits: SHOP_DAILY } };
    await store.add({ sender: 'ana', recipient: null, text: 'go', room });
    let notice = null;
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(zurich(`2026-11-29T23:5${i}:00`, 1));
      const m = (await store.add({ sender: i % 2 ? 'quill' : 'scout', recipient: null, text: `n${i}`, room }))!;
      notice = await postGuardNotice(store, m, ctx);
    }
    assert.equal(notice?.text, pauseText('day', budget === 'workshop' ? SHOP_DAILY : DAILY, budget));
    const sent: string[] = [];
    const wakeup = createWakeup({
      store, roster: ROSTER, sleep: async () => {}, debounceMs: 0, enforcePublicTarget: false,
      fallbackTargets: { quill: { url: 'https://quill.example/wake', secret: 'quill-secret-0123456789' } },
      fetch: (async (url: string) => { sent.push(url); return new Response(null, { status: 204 }); }) as unknown as typeof fetch,
      guard: async (b) => (await currentGuard(store, ctx, b)).tripped,
      budgetOf: (r) => (r === 'workshop' ? 'workshop' : 'main'),
    });

    vi.setSystemTime(zurich('2026-11-29T23:59:00', 1));
    const late = (await store.add({ sender: 'scout', recipient: 'quill', text: '@quill one more', room }))!;
    assert.equal((await wakeup.onMessage(late))?.status, 'paused', 'paused at 23:59');
    assert.deepEqual(sent, []);

    vi.setSystemTime(zurich('2026-11-30T00:01:00', 1));
    assert.equal((await currentGuard(store, ctx, budget)).tripped, null);
    const early = (await store.add({ sender: 'scout', recipient: 'quill', text: '@quill good morning', room }))!;
    assert.equal(await postGuardNotice(store, early, ctx), null, 'no notice: the new day has one message');
    assert.equal((await wakeup.onMessage(early))?.status, 'delivered', 'woken at 00:01, no human wrote');
    assert.deepEqual(sent, ['https://quill.example/wake']);
  });
}

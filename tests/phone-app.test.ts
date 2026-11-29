// The phone app's pure helpers (lib/phone.ts): where an address leads, and back.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { hubName } from '../lib/env-label';
import { SCREEN_ENTRY, brainOf, dayStartIn, closeStep, historyStep, hubMessageHref, noteWithoutBrain, parseScreen, phoneColumns, phoneHref, phoneRoute, prOf, screenParam, shortAgo, sparkPoints } from '../lib/phone';
import { mergeTimesOnDay } from '../lib/prs-today';
import type { RoadmapItem } from '../lib/roadmap';

test('the address picks the tab and the screen; a message link opens the chat', () => {
  assert.deepEqual(phoneRoute(''), { tab: 'needs', screen: null, msg: null });
  assert.deepEqual(phoneRoute('?tab=roadmap'), { tab: 'roadmap', screen: null, msg: null });
  assert.deepEqual(phoneRoute('?tab=nope'), { tab: 'needs', screen: null, msg: null });
  assert.deepEqual(phoneRoute('?msg=1839'), { tab: 'chat', screen: null, msg: 1839 });
  assert.deepEqual(phoneRoute('?tab=roadmap&msg=7'), { tab: 'chat', screen: null, msg: 7 });
  assert.deepEqual(phoneRoute('?msg=-3'), { tab: 'needs', screen: null, msg: null });
  assert.deepEqual(phoneRoute('?msg=1.5'), { tab: 'needs', screen: null, msg: null });
  assert.deepEqual(phoneRoute('?screen=decision:dc_ab12'), { tab: 'needs', screen: { kind: 'decision', id: 'dc_ab12' }, msg: null });
});

test('only known screens open; a decision id must look like one', () => {
  assert.equal(parseScreen(null), null);
  assert.equal(parseScreen('decision:<script>'), null);
  assert.equal(parseScreen('decision:'), null);
  assert.equal(parseScreen('native:siri'), null);
  assert.equal(parseScreen('watch'), null);
  // Every part counts.
  assert.equal(parseScreen('voice:extra'), null);
  assert.equal(parseScreen('search:'), null);
  assert.equal(parseScreen('decision:dc_1:junk'), null);
  assert.equal(parseScreen('decision:dc_1x2:'), null);
  for (const s of ['voice', 'search', 'paging', 'decision:dc_1x2']) assert.equal(screenParam(parseScreen(s)), s);
  assert.equal(screenParam(null), null);
});

test('every place has an address that leads back to it', () => {
  assert.equal(phoneHref('needs', null, null), '/m');
  assert.equal(phoneHref('roadmap', null, null), '/m?tab=roadmap');
  assert.equal(phoneHref('chat', null, 42), '/m?msg=42');
  assert.equal(phoneHref('chat', null, null), '/m?tab=chat');
  // A message belongs to the chat: on another tab it is dropped.
  assert.equal(phoneHref('activity', null, 42), '/m?tab=activity');
  assert.equal(phoneHref('needs', { kind: 'decision', id: 'dc_9' }, null), '/m?screen=decision%3Adc_9');
  const places = [
    { tab: 'needs', screen: null, msg: null },
    { tab: 'chat', screen: { kind: 'search' }, msg: 5 },
    { tab: 'roadmap', screen: { kind: 'voice' }, msg: null },
    { tab: 'activity', screen: { kind: 'paging' }, msg: null },
    { tab: 'needs', screen: { kind: 'decision', id: 'dc_ab12' }, msg: null },
  ] as const;
  for (const place of places) {
    const href = phoneHref(place.tab, place.screen, place.msg);
    assert.deepEqual(phoneRoute(href.slice('/m'.length)), place, href);
  }
});

test('a message on the full hub page', () => {
  assert.equal(hubMessageHref(966), '/#m-966');
});

test('short ages for narrow rows', () => {
  assert.equal(shortAgo(5_000), '5 s');
  assert.equal(shortAgo(4 * 60_000), '4 min');
  assert.equal(shortAgo(3 * 3_600_000), '3 h');
  assert.equal(shortAgo(3 * 86_400_000), '3 d');
  assert.equal(shortAgo(null), '—');
  assert.equal(shortAgo(-1), '—');
});

test('the phone app has the hub page\'s name, so playground and live can be told apart', () => {
  assert.equal(hubName({}), 'Trialog');
  assert.equal(hubName({ HUB_NAME: '  Trialog Playground ' }), 'Trialog Playground');
  assert.equal(hubName({ HUB_NAME: '   ' }), 'Trialog');
  assert.equal(hubName({ HUB_NAME: 'x'.repeat(80) }).length, 60);
});

test('history: a screen pushes a marked entry; screen to screen keeps the mark; only a marked entry closes by going back', () => {
  const search = { kind: 'search' } as const;
  const decision = { kind: 'decision', id: 'dc_1x2' } as const;
  // Opened from a tab: a new entry, marked as ours. A tab change: a new entry, unmarked.
  assert.deepEqual(historyStep(null, decision, null), { how: 'push', state: SCREEN_ENTRY });
  assert.deepEqual(historyStep(decision, null, SCREEN_ENTRY), { how: 'push', state: null });
  // Screen to screen takes the entry and keeps whatever mark it had.
  assert.deepEqual(historyStep(decision, search, SCREEN_ENTRY), { how: 'replace', state: SCREEN_ENTRY });
  // A screen that came by a link (no mark) stays unmarked, so it never closes by stepping out of /m.
  assert.deepEqual(historyStep(decision, search, null), { how: 'replace', state: null });
  assert.equal(closeStep(SCREEN_ENTRY), 'back');
  assert.equal(closeStep(null), 'replace');
  assert.equal(closeStep({ other: true }), 'replace');
  assert.equal(closeStep(historyStep(decision, search, null).state), 'replace');
});

test('a card note gives its brain and its pull request', () => {
  assert.equal(brainOf('Brain: Opus 5.5 · High'), 'Opus 5.5 · High');
  assert.equal(brainOf('PR 190, in review | Brain: Sonnet 5.5 · Medium'), 'Sonnet 5.5 · Medium');
  assert.equal(brainOf('no brain here'), null);
  assert.equal(prOf('PR 190, in review'), 190);
  assert.equal(prOf('live (PR #77)'), 77);
  assert.equal(prOf('mock 3'), null);
  assert.equal(noteWithoutBrain('PR 190, in review | Brain: Opus 5.5 · High'), 'PR 190, in review');
});

test('the roadmap on a phone: Now and Next in board order, Done newest first', () => {
  const card = (id: string, column: RoadmapItem['column'], position: number, moved_at: string | null = null) =>
    ({ id, column, position, title: id, note: '', owner: null, updated_by: 'grok', updated_at: '2026-11-01T00:00:00Z', moved_at } as unknown as RoadmapItem);
  const cols = phoneColumns([card('b', 'now', 2), card('a', 'now', 1), card('old', 'done', 0, '2026-11-01T00:00:00Z'), card('new', 'done', 1, '2026-11-29T00:00:00Z'), card('n', 'next', 0)]);
  assert.deepEqual(cols.now.map((c) => c.id), ['a', 'b']);
  assert.deepEqual(cols.done.map((c) => c.id), ['new', 'old']);
  assert.deepEqual(cols.next.map((c) => c.id), ['n']);
});

test('the PRs-today line', () => {
  const start = Date.parse('2026-11-29T00:00:00Z');
  // No merges: a flat baseline across the whole width.
  assert.equal(sparkPoints([], start, start + 1000, 4), '0,32.0 200,32.0');
  // One merge at noon of a full day: up a step at the middle, then flat to now.
  assert.equal(sparkPoints(['2026-11-29T12:00:00Z'], start, start + 86_400_000, 2), '0,32.0 100.0,17.0 200,17.0');
  // Yesterday's merge is left out; the line still reaches the right edge.
  assert.equal(sparkPoints(['2026-11-28T23:00:00Z'], start, start + 1000, 2), '0,32.0 200,32.0');
  // A merge a little after `now` (the hub's clock ahead): kept, and it sets the right edge.
  const now = start + 3_600_000;
  assert.equal(sparkPoints([new Date(now + 60_000).toISOString()], start, now, 1), '0,32.0 200.0,2.0 200,2.0');
  assert.deepEqual(mergeTimesOnDay([{ number: 1, title: '', merged_at: '2026-11-29T09:00:00Z' }, { number: 2, title: '', merged_at: '2026-11-28T09:00:00Z' }], Date.parse('2026-11-29T12:00:00Z')), ['2026-11-29T09:00:00Z']);
});

test('«today» starts at midnight in Zurich, whatever zone the phone is in', () => {
  const iso = (t: number) => new Date(t).toISOString();
  // Winter (UTC+1), summer (UTC+2).
  assert.equal(iso(dayStartIn(Date.parse('2026-11-29T12:00:00Z'))), '2026-11-28T23:00:00.000Z');
  assert.equal(iso(dayStartIn(Date.parse('2026-07-01T12:00:00Z'))), '2026-06-30T22:00:00.000Z');
  // 23:30 UTC is already the next day in Zurich.
  assert.equal(iso(dayStartIn(Date.parse('2026-11-29T23:30:00Z'))), '2026-11-29T23:00:00.000Z');
  // The days the clocks change: midnight is still on the old time.
  assert.equal(iso(dayStartIn(Date.parse('2026-03-29T12:00:00Z'))), '2026-03-28T23:00:00.000Z');
  assert.equal(iso(dayStartIn(Date.parse('2026-10-25T12:00:00Z'))), '2026-10-24T22:00:00.000Z');
  // The day the hub counted wins over the clock (a report from just before midnight).
  assert.equal(iso(dayStartIn(Date.parse('2026-11-30T00:10:00Z'), 'Europe/Zurich', '2026-11-29')), '2026-11-28T23:00:00.000Z');
  // Another zone, for the helper itself.
  assert.equal(iso(dayStartIn(Date.parse('2026-11-29T12:00:00Z'), 'America/New_York')), '2026-11-29T05:00:00.000Z');
});

// The phone app's pure helpers (lib/phone.ts): where an address leads, and back.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { hubName } from '../lib/env-label';
import { SCREEN_ENTRY, closeStep, historyStep, hubMessageHref, parseScreen, phoneHref, phoneRoute, screenParam, shortAgo } from '../lib/phone';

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

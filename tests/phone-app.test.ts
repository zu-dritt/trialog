// The phone app's pure helpers (lib/phone.ts): where an address leads, and back; what «Needs me» and the chat show.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { hubName } from '../lib/env-label';
import { CHAT_KEEP, SCREEN_ENTRY, bubbleIsCut, bubbleText, clock, closeStep, decisionText, focusIn, historyStep, hubMessageHref, imageProblem, mergeMessages, parseScreen, phoneHref, phoneRoute, pollsWaitingOn, screenParam, settledBy, shortAgo, stillWaiting, tidyMarks, uploadFailed } from '../lib/phone';
import { agentChip } from '../app/m/needs-me';
import type { ForYouItem } from '../lib/for-you';
import type { Poll } from '../lib/shared';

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

test('a decision prompt without the name it is addressed to', () => {
  assert.equal(decisionText('@david Ship v0.3 build 52?'), 'Ship v0.3 build 52?');
  assert.equal(decisionText('Ship v0.3 build 52 to @grok?'), 'Ship v0.3 build 52 to @grok?');
  // Hyphenated names (NAME_PATTERN) and any case.
  assert.equal(decisionText('@release-bot Tag v0.3?'), 'Tag v0.3?');
  assert.equal(decisionText('@David Ship it?'), 'Ship it?');
  assert.equal(decisionText('@ no name here'), '@ no name here');
});

test('polls wait on me while they are open, not mine and not voted on; oldest first', () => {
  const poll = (id: string, creator: string, created_at: string, voters: string[] = [], closed_at: string | null = null): Poll =>
    ({ id, message_id: 1, creator, question: id, options: [{ text: 'a', voters }], closed_at, created_at } as unknown as Poll);
  const polls = [
    poll('newer', 'grok', '2026-11-29T10:00:00Z'),
    poll('older', 'claude', '2026-11-29T09:00:00Z'),
    poll('mine', 'david', '2026-11-29T08:00:00Z'),
    poll('voted', 'grok', '2026-11-29T08:00:00Z', ['david']),
    poll('closed', 'grok', '2026-11-29T08:00:00Z', [], '2026-11-29T11:00:00Z'),
  ];
  assert.deepEqual(pollsWaitingOn(polls, 'david').map((p) => p.id), ['older', 'newer']);
});

test('an answer hides the decision and the wait its creator set with it, until the hub lists them anew', () => {
  const item = (kind: ForYouItem['kind'], key: string, since: string): ForYouItem => ({ kind, key, text: key, href: null, since });
  const decision = { ...item('decision', 'decision-dc_8', '2026-11-29T10:00:00Z'), decision: { id: 'dc_8' } };
  const googleWait = item('flight', 'flight-google', '2026-11-29T10:02:00Z');
  const grokWait = item('flight', 'flight-grok', '2026-11-29T10:01:00Z');
  const items = [decision, googleWait, grokWait];

  const settled = settledBy(items, decision, 'google');
  assert.deepEqual(settled.map((s) => s.key), ['decision-dc_8', 'flight-google']);
  assert.deepEqual(stillWaiting(items, settled).map((i) => i.key), ['flight-grok']);
  // Google sets a new flight: its wait is back.
  const later = item('flight', 'flight-google', '2026-11-29T10:30:00Z');
  assert.deepEqual(stillWaiting([decision, later], settled).map((i) => i.key), ['flight-google']);

  // A wait set long before the decision is about something else: it stays.
  const oldWait = item('flight', 'flight-google', '2026-11-29T09:00:00Z');
  assert.deepEqual(settledBy([decision, oldWait], decision, 'google').map((s) => s.key), ['decision-dc_8']);
  // An old decision answered today: the agent's current wait, set hours later, is about something else.
  const todaysWait = item('flight', 'flight-google', '2026-11-29T16:00:00Z');
  assert.deepEqual(settledBy([decision, todaysWait], decision, 'google').map((s) => s.key), ['decision-dc_8']);
  // Within ten minutes either side counts; just over does not.
  assert.equal(settledBy([decision, item('flight', 'flight-google', '2026-11-29T09:50:00Z')], decision, 'google').length, 2);
  assert.equal(settledBy([decision, item('flight', 'flight-google', '2026-11-29T10:10:00Z')], decision, 'google').length, 2);
  assert.equal(settledBy([decision, item('flight', 'flight-google', '2026-11-29T10:10:01Z')], decision, 'google').length, 1);
  // Unknown creator: only the decision.
  assert.deepEqual(settledBy(items, decision, null).map((s) => s.key), ['decision-dc_8']);
});

test('an agent chip says silent when its heartbeat is grey', () => {
  assert.equal(agentChip({ participant: 'grok', word: 'working', heartbeat: 'green' } as never), 'Grok · working');
  assert.equal(agentChip({ participant: 'claude', word: 'working', heartbeat: 'grey' } as never, 'Claude'), 'Claude · silent');
});

test('the phone app has the hub page\'s name, so playground and live can be told apart', () => {
  assert.equal(hubName({}), 'Trialog');
  assert.equal(hubName({ HUB_NAME: '  Trialog Playground ' }), 'Trialog Playground');
  assert.equal(hubName({ HUB_NAME: '   ' }), 'Trialog');
  assert.equal(hubName({ HUB_NAME: 'x'.repeat(80) }).length, 60);
});

test('the chat merges each poll by id, oldest first, and keeps the latest', () => {
  const m = (id: number, text = `m${id}`) => ({ id, text });
  assert.deepEqual(mergeMessages([m(1), m(3)], [m(2), m(4)]).map((x) => x.id), [1, 2, 3, 4]);
  // A newer copy wins (a poll's tally, an edit).
  assert.equal(mergeMessages([m(1, 'old')], [m(1, 'new')])[0].text, 'new');
  assert.deepEqual(mergeMessages([m(1), m(2), m(3)], [m(4)], 2).map((x) => x.id), [3, 4]);
});

test('a chat bubble shows a decision without its @name and cuts long text', () => {
  assert.equal(bubbleText({ text: '@david Ship v0.3 build 52?', decision: { id: 'dc_1' } as never }), 'Ship v0.3 build 52?');
  assert.equal(bubbleText({ text: '@grok have a look', decision: null }), '@grok have a look');
  assert.equal(bubbleText({ text: 'x'.repeat(10), decision: null }, 4), 'xxxx…');
  assert.equal(bubbleText({ text: '😀😀😀', decision: null }, 2), '😀😀…');
  assert.equal(bubbleText({ text: '', decision: null }), '');
});

test('a linked message is shown, elsewhere (older or another room), or still loading', () => {
  const list = [{ id: 40 }, { id: 41 }];
  assert.equal(focusIn(list, null, true), 'none');
  assert.equal(focusIn(list, 41, true), 'shown');
  assert.equal(focusIn(list, 3, true), 'elsewhere');
  assert.equal(focusIn([], 3, false), 'loading');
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

test('at the chat\'s limit the count stays put but the newest id moves: the scroll follows the id', () => {
  const full = Array.from({ length: CHAT_KEEP }, (_, i) => ({ id: i + 1 }));
  const next = mergeMessages(full, [{ id: CHAT_KEEP + 1 }]);
  assert.equal(next.length, full.length);
  assert.notEqual(next[next.length - 1].id, full[full.length - 1].id);
});

test('an image the hub won\'t take is named before it is uploaded; a refused upload says which one', () => {
  assert.equal(imageProblem({ name: 'a.png', type: 'image/png' }), null);
  assert.equal(imageProblem({ name: 'b.webp', type: 'image/webp' }), null);
  assert.equal(imageProblem({ name: 'unknown', type: '' }), null);
  assert.match(imageProblem({ name: 'IMG_1.HEIC', type: 'image/heic' }) ?? '', /«IMG_1\.HEIC» can't be sent: only PNG, JPEG and WebP/);
  assert.match(imageProblem({ name: '', type: 'application/pdf' }) ?? '', /^«This file»/);
  assert.equal(uploadFailed('big.jpg', 'The image has more than 40 million pixels.'), '«big.jpg» wasn\'t sent: The image has more than 40 million pixels.');
  assert.equal(uploadFailed('', 'x'), '«The image» wasn\'t sent: x');
});

test('tidying marks only the words it added or changed', () => {
  const runs = tidyMarks('uh grok start round two tomorrow like nine', 'Grok, start round 2 tomorrow at 09:00.');
  assert.deepEqual(runs.filter((r) => r.changed).map((r) => r.text.trim()), ['2', 'at 09:00.']);
  assert.equal(runs.map((r) => r.text).join(''), 'Grok, start round 2 tomorrow at 09:00.');
});

test('a spoken search loses its filler and finds the agent named', async () => {
  const { spokenQuery } = await import('../app/m/search');
  const names = [{ name: 'grok', label: 'Grok' }, { name: 'claude', label: 'Claude' }];
  assert.deepEqual(spokenQuery('What did Grok say about the probes?', names), { words: 'probes', from: 'grok' });
  assert.deepEqual(spokenQuery('migration snapshot', names), { words: 'migration snapshot', from: null });
  assert.deepEqual(spokenQuery("what did Grok's probes say", names), { words: 'probes', from: 'grok' }, 'a possessive names the agent');
  assert.deepEqual(spokenQuery('what did Grok say', names), { words: '', from: 'grok' }, 'only the agent: no words left');
  assert.equal(spokenQuery('one two three four five six seven eight nine ten', names).words.split(' ').length, 8, 'at most as many words as the API takes');
});

test('the recording timer reads m:ss', () => {
  assert.equal(clock(0), '0:00');
  assert.equal(clock(7), '0:07');
  assert.equal(clock(65), '1:05');
  assert.equal(clock(600), '10:00');
});

test('a long bubble is cut with «More», and opened in full; a short one is never cut', () => {
  const long = { text: 'word '.repeat(200).trim(), decision: null };
  assert.equal(bubbleIsCut(long), true);
  assert.equal([...bubbleText(long)].length, 601);
  assert.equal(bubbleText(long, undefined, true), long.text);
  const short = { text: 'Ship it?', decision: null };
  assert.equal(bubbleIsCut(short), false);
  assert.equal(bubbleText(short, undefined, true), 'Ship it?');
  // Counted in characters, not code units, and after the «@name » of a decision is gone.
  assert.equal(bubbleIsCut({ text: '😀😀😀', decision: null }, 3), false);
  assert.equal(bubbleIsCut({ text: '@release-bot abc', decision: { id: 'dc_1' } as never }, 3), false);
  assert.equal(bubbleIsCut({ text: '@release-bot abc', decision: null }, 3), true);
});

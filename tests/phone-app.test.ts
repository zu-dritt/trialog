// The phone app's pure helpers (lib/phone.ts) and today's merge times for its Activity tab.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { brainOf, noteWithoutBrain, parseScreen, phoneColumns, phoneRoute, prOf, screenParam, shortAgo, sparkPoints, tidyMarks } from '../lib/phone';
import { mergeTimesOnDay } from '../lib/prs-today';
import type { RoadmapItem } from '../lib/roadmap';

test('the address picks the tab and the screen; a message link opens the chat', () => {
  assert.deepEqual(phoneRoute('?tab=roadmap'), { tab: 'roadmap', screen: null, msg: null });
  assert.deepEqual(phoneRoute('?tab=nope'), { tab: 'needs', screen: null, msg: null });
  assert.deepEqual(phoneRoute('?msg=1839'), { tab: 'chat', screen: null, msg: 1839 });
  assert.deepEqual(phoneRoute('?screen=decision:dc_ab12'), { tab: 'needs', screen: { kind: 'decision', id: 'dc_ab12' }, msg: null });
  assert.equal(parseScreen('native:siri')?.kind, 'native');
  assert.equal(parseScreen('native:watch'), null);
  assert.equal(parseScreen('decision:<script>'), null);
  for (const s of ['voice', 'search', 'paging', 'translate', 'native:island', 'decision:dc_1x2']) assert.equal(screenParam(parseScreen(s)), s);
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

test('tidying marks only the words it added or changed', () => {
  const runs = tidyMarks('uh grok start round two tomorrow like nine', 'Grok, start round 2 tomorrow at 09:00.');
  assert.deepEqual(runs.filter((r) => r.changed).map((r) => r.text.trim()), ['2', 'at 09:00.']);
  assert.equal(runs.map((r) => r.text).join(''), 'Grok, start round 2 tomorrow at 09:00.');
});

test('short ages and the PRs-today line', () => {
  assert.equal(shortAgo(5_000), '5 s');
  assert.equal(shortAgo(4 * 60_000), '4 min');
  assert.equal(shortAgo(null), '—');
  const start = Date.parse('2026-11-29T00:00:00Z');
  assert.equal(sparkPoints([], start, start + 1000, 4), '0,32.0');
  assert.equal(sparkPoints(['2026-11-29T12:00:00Z'], start, start + 86_400_000, 2).split(' ').length, 2);
  assert.deepEqual(mergeTimesOnDay([{ number: 1, title: '', merged_at: '2026-11-29T09:00:00Z' }, { number: 2, title: '', merged_at: '2026-11-28T09:00:00Z' }], Date.parse('2026-11-29T12:00:00Z')), ['2026-11-29T09:00:00Z']);
});

test('a spoken search loses its filler and finds the agent named', async () => {
  const { spokenQuery } = await import('../app/m/search');
  const names = [{ name: 'grok', label: 'Grok' }, { name: 'claude', label: 'Claude' }];
  assert.deepEqual(spokenQuery('What did Grok say about the probes?', names), { words: 'probes', from: 'grok' });
  assert.deepEqual(spokenQuery('migration snapshot', names), { words: 'migration snapshot', from: null });
});

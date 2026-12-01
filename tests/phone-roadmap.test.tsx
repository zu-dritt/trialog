// The roadmap on the phone: Now and Next are open, Later and Done are folded until tapped.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { RoadmapBoard } from '../app/m/roadmap';
import type { RoadmapItem } from '../lib/roadmap';

const card = (id: string, column: RoadmapItem['column'], title: string, position = 0): RoadmapItem => ({
  id, column, position, title, note: '', owner: 'claude', updated_by: 'claude', updated_at: '2026-11-30T10:00:00Z',
  progress: null, status: '', progress_at: null, description: '', attachments: [], reviewer: null, raised_by: null, moved_by: null, moved_at: null, entered_next_at: null, brain: '', costs: [],
});
const ITEMS = [card('a', 'now', 'Build the thing'), card('b', 'next', 'Plan the next thing'), card('c', 'later', 'Maybe someday'), card('d', 'done', 'Shipped long ago')];
const html = (open?: ('later' | 'done')[]) => renderToStaticMarkup(<RoadmapBoard items={ITEMS} repo={null} error="" busy={null} onMove={() => {}} onVoice={() => {}} open={open} />);

test('Now and Next show their cards, in that order, with no tab bar', () => {
  const out = html();
  assert.ok(out.includes('Build the thing') && out.includes('Plan the next thing'));
  assert.ok(out.indexOf('Build the thing') < out.indexOf('Plan the next thing'));
  assert.doesNotMatch(out, /role="tablist"/);
});

test('Later and Done are folded by default: only a count, below Next', () => {
  const out = html();
  assert.doesNotMatch(out, /Maybe someday|Shipped long ago/);
  assert.match(out, /aria-expanded="false"[^>]*>(?:<span>Later · 1<\/span>)/);
  assert.match(out, /<span>Done · 1<\/span>/);
  assert.ok(out.indexOf('Plan the next thing') < out.indexOf('Later · 1') && out.indexOf('Later · 1') < out.indexOf('Done · 1'));
});

test('unfolded, Later and Done show their cards', () => {
  const out = html(['later', 'done']);
  assert.ok(out.includes('Maybe someday') && out.includes('Shipped long ago'));
  assert.match(out, /aria-expanded="true"/);
});

test('a column with nothing in it has no fold, and an empty Now says so', () => {
  const out = renderToStaticMarkup(<RoadmapBoard items={[card('b', 'next', 'Only next')]} repo={null} error="" busy={null} onMove={() => {}} onVoice={() => {}} />);
  assert.doesNotMatch(out, /Later ·|Done ·/);
  assert.match(out, /Nothing in Now\./);
});

// The retro panel: why streaks ended this week, one bar per cause, under the streak and on the phone.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { BreakCausesView } from '../app/streak-causes';
import { StreakView } from '../app/streak';
import { groupBreaks } from '../lib/streak-causes';
import { computeStreak, type StreakBreak } from '../lib/streak';

const NOW = Date.UTC(2026, 10, 30, 12);
const brk = (id: number, reason: string, hoursAgo: number, participant = 'david'): StreakBreak => ({ id, participant, reason, created_at: new Date(NOW - hoursAgo * 3_600_000).toISOString() });
const week = () => groupBreaks([
  brk(1, 'the guard paused claude', 2, 'claude'),
  brk(2, 'guard budget used up', 30),
  brk(3, 'CI red twice', 5, 'grok'),
], 7, NOW);

test('one bar per cause that happened, busiest first and full width, with the latest reason as written', () => {
  const html = renderToStaticMarkup(<BreakCausesView report={week()} />);
  assert.match(html, /data-breaks="total">3 breaks · 7 days</);
  const causes = [...html.matchAll(/data-cause="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(causes, ['guard', 'ci'], 'causes with no break are left out');
  assert.match(html, /Guard pause.*width:100%.*<b[^>]*>2<\/b>/s);
  assert.match(html, /CI red.*width:50%/s);
  assert.match(html, /«the guard paused claude» \(Claude\)/);
});

test('names come from the roster: the orchestrator shows as its label, not its name', () => {
  const html = renderToStaticMarkup(<BreakCausesView report={groupBreaks([brk(1, 'the guard paused', 1, 'david')], 7, NOW)} participants={[{ name: 'david', kind: 'human', color: 0, label: 'Orchestrator' }]} />);
  assert.match(html, /«the guard paused» \(Orchestrator\)/);
});

test('a quiet week says so', () => {
  const html = renderToStaticMarkup(<BreakCausesView report={groupBreaks([], 7, NOW)} />);
  assert.match(html, /No streak ended in the last 7 days/);
  assert.match(html, /0 breaks · 7 days/);
});

test('the streak view shows the panel when it has the causes, and not without', () => {
  const report = { repo: 'o/r', base: 'playground', problem: null, ...computeStreak([], []) };
  assert.match(renderToStaticMarkup(<StreakView report={report} causes={week()} />), /aria-label="Why streaks ended"/);
  assert.ok(!renderToStaticMarkup(<StreakView report={report} />).includes('Why streaks ended'));
});

test('the Guard panel and the phone\'s Activity tab both read the week\'s breaks', () => {
  assert.match(readFileSync(new URL('../app/streak.tsx', import.meta.url), 'utf8'), /api\('\/api\/streak\/breaks\?days=7'\)/);
  const activity = readFileSync(new URL('../app/m/activity.tsx', import.meta.url), 'utf8');
  assert.match(activity, /usePoll<BreaksByCause>\(api, '\/api\/streak\/breaks\?days=7'/);
  assert.match(activity, /<BreakCausesView report=\{causes\.data\} participants=\{participants\} \/>/);
  assert.match(readFileSync(new URL('../app/m/page.tsx', import.meta.url), 'utf8'), /<ActivityTab api=\{api\} repo=\{REPO\} participants=\{participants\}/);
});

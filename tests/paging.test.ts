// Paging: the hub sets how loud a push is, with a limit per agent per hour and quiet hours (lib/paging.ts).
import { afterEach, beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { PAGES_PER_HOUR, URGENT_PER_HOUR, apnsForLevel, inQuietHours, levelFor, pageLevel, resetPagingForTests } from '../lib/paging';

beforeEach(() => resetPagingForTests());
afterEach(() => vi.restoreAllMocks());

test('paging: the hub sets the level and the chime', () => {
  assert.equal(levelFor({ kind: 'flight', text: 'Google is down, needs your go for a rollback' }), 'urgent');
  assert.equal(levelFor({ kind: 'flight', text: 'David: the hub went down' }), 'urgent');
  assert.equal(levelFor({ kind: 'flight', text: 'David: Vercel outage, deploy waits' }), 'urgent');
  assert.equal(levelFor({ kind: 'flight', text: 'David: merge PR 37' }), 'needs-you');
  assert.equal(levelFor({ kind: 'message', toHuman: true }), 'normal');
  assert.equal(levelFor({ kind: 'decision', toHuman: true }), 'needs-you', 'a decision for a human blocks on them');
  assert.equal(levelFor({ kind: 'decision', toHuman: false }), 'fyi');
  assert.equal(levelFor({ kind: 'for-you' }), 'normal', 'the morning list keeps the ordinary push');
  assert.deepEqual(apnsForLevel('urgent'), { interruptionLevel: 'time-sensitive', sound: 'alarm.caf' });
  assert.deepEqual(apnsForLevel('normal'), { interruptionLevel: 'active', sound: 'default' });
  assert.deepEqual(apnsForLevel('fyi'), { interruptionLevel: 'passive', sound: null });
});

test('paging: everyday CI talk in a wait is not urgent', () => {
  for (const text of [
    'David: tests failing on PR 37, look when you can',
    'David: broken link in the README',
    'David: write down the plan for v0.4',
    'David: slow down the release?',
    'David: rollback plan for the migration',
    'David: download the build',
    'David: countdown to the release',
  ]) assert.equal(levelFor({ kind: 'flight', text }), 'needs-you', text);
});

test('paging: an agent pages a human with needs-you at most PAGES_PER_HOUR times an hour', () => {
  const now = Date.parse('2026-11-29T10:00:00Z');
  for (let i = 0; i < PAGES_PER_HOUR; i++) assert.equal(pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: now + i, quietHours: '' }), 'needs-you');
  assert.equal(pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: now + 10, quietHours: '' }), 'fyi');
  assert.equal(pageLevel({ asked: 'urgent', agent: 'grok', human: 'david', now: now + 10, quietHours: '' }), 'urgent', 'urgent has its own budget');
  assert.equal(pageLevel({ asked: 'needs-you', agent: 'claude', human: 'david', now: now + 10, quietHours: '' }), 'needs-you', 'another agent has its own limit');
  assert.equal(pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: now + 3_600_001, quietHours: '' }), 'needs-you', 'an hour later it rings again');
});

test('paging: past its own budget urgent follows the needs-you rules, budget included', () => {
  const now = Date.parse('2026-11-29T10:00:00Z');
  const levels = Array.from({ length: URGENT_PER_HOUR + PAGES_PER_HOUR + 2 }, (_, i) => pageLevel({ asked: 'urgent', agent: 'grok', human: 'david', now: now + i, quietHours: '22:00–07:00' }));
  assert.deepEqual(levels, [
    ...Array(URGENT_PER_HOUR).fill('urgent'),
    ...Array(PAGES_PER_HOUR).fill('needs-you'),
    'fyi',
    'fyi',
  ]);
  assert.equal(pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: now + 100, quietHours: '' }), 'fyi', 'a turned-down urgent spends the needs-you budget');
});

test('paging: an over-budget urgent at night is quiet', () => {
  const night = Date.parse('2026-11-29T23:30:00Z'); // 00:30 in Zurich
  const levels = Array.from({ length: URGENT_PER_HOUR + 20 }, (_, i) => pageLevel({ asked: 'urgent', agent: 'grok', human: 'david', now: night + i, quietHours: '22:00–07:00' }));
  assert.deepEqual(levels.slice(0, URGENT_PER_HOUR), Array(URGENT_PER_HOUR).fill('urgent'), 'in budget, urgent rings through quiet hours');
  assert.deepEqual(levels.slice(URGENT_PER_HOUR), Array(20).fill('fyi'), 'a looping «is down» wait does not ring all night');
});

test('paging: a page that is not recorded does not spend the budget', () => {
  const now = Date.parse('2026-11-29T10:00:00Z');
  for (let i = 0; i < PAGES_PER_HOUR * 2; i++) pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: now + i, quietHours: '', record: false });
  assert.equal(pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: now + 100, quietHours: '' }), 'needs-you');
});

test('paging: quiet hours mute needs-you, never urgent', () => {
  const night = Date.parse('2026-11-29T23:30:00Z'); // 00:30 in Zurich
  assert.equal(inQuietHours(night, '22:00–07:00'), true);
  assert.equal(inQuietHours(Date.parse('2026-11-29T11:00:00Z'), '22:00-07:00'), false);
  assert.equal(pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: night, quietHours: '22:00–07:00' }), 'fyi');
  assert.equal(pageLevel({ asked: 'urgent', agent: 'grok', human: 'david', now: night, quietHours: '22:00–07:00' }), 'urgent');
});

test('paging: quiet hours take one-digit hours, and say once when they cannot be read', () => {
  const morning = Date.parse('2026-11-29T05:30:00Z'); // 06:30 in Zurich
  assert.equal(inQuietHours(morning, '22:00–7:00'), true);
  assert.equal(inQuietHours(morning, '7:00–22:00'), false);
  assert.equal(inQuietHours(Date.parse('2026-11-29T07:30:00Z'), '7:00–22:00'), true);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  assert.equal(inQuietHours(morning, ''), false);
  assert.equal(inQuietHours(morning, undefined), false);
  assert.equal(warn.mock.calls.length, 0, 'unset quiet hours are no mistake');
  assert.equal(inQuietHours(morning, '10pm-7am'), false);
  assert.equal(inQuietHours(morning, '10pm-7am'), false);
  assert.equal(inQuietHours(morning, '25:00–07:00'), false);
  assert.equal(warn.mock.calls.length, 2, 'one warning per unreadable setting, not per push');
  assert.match(String(warn.mock.calls[0][0]), /quiet hours «10pm-7am» can't be read/);
});

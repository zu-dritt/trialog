// Paging: the hub sets how loud a push is, with a limit per agent per hour and quiet hours (lib/paging.ts).
import { beforeEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { PAGES_PER_HOUR, apnsForLevel, inQuietHours, levelFor, pageLevel, resetPagingForTests } from '../lib/paging';

beforeEach(() => resetPagingForTests());

test('paging: the hub sets the level and the chime', () => {
  assert.equal(levelFor({ kind: 'flight', text: 'Google is down, needs your go for a rollback' }), 'urgent');
  assert.equal(levelFor({ kind: 'flight', text: 'David: merge PR 37' }), 'needs-you');
  assert.equal(levelFor({ kind: 'message', toHuman: true }), 'normal');
  assert.deepEqual(apnsForLevel('urgent'), { interruptionLevel: 'time-sensitive', sound: 'alarm.caf' });
  assert.deepEqual(apnsForLevel('fyi'), { interruptionLevel: 'passive', sound: null });
});

test('paging: an agent pages a human loudly at most PAGES_PER_HOUR times an hour', () => {
  const now = Date.parse('2026-11-29T10:00:00Z');
  for (let i = 0; i < PAGES_PER_HOUR; i++) assert.equal(pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: now + i, quietHours: '' }), 'needs-you');
  assert.equal(pageLevel({ asked: 'urgent', agent: 'grok', human: 'david', now: now + 10, quietHours: '' }), 'fyi');
  assert.equal(pageLevel({ asked: 'needs-you', agent: 'claude', human: 'david', now: now + 10, quietHours: '' }), 'needs-you', 'another agent has its own limit');
  assert.equal(pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: now + 3_600_001, quietHours: '' }), 'needs-you', 'an hour later it rings again');
});

test('paging: quiet hours mute needs-you, never urgent', () => {
  const night = Date.parse('2026-11-29T23:30:00Z'); // 00:30 in Zurich
  assert.equal(inQuietHours(night, '22:00–07:00'), true);
  assert.equal(inQuietHours(Date.parse('2026-11-29T11:00:00Z'), '22:00-07:00'), false);
  assert.equal(pageLevel({ asked: 'needs-you', agent: 'grok', human: 'david', now: night, quietHours: '22:00–07:00' }), 'fyi');
  assert.equal(pageLevel({ asked: 'urgent', agent: 'grok', human: 'david', now: night, quietHours: '22:00–07:00' }), 'urgent');
});

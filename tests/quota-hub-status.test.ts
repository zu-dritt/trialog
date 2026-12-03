// The plan quota on the coordinator seat's hub status line (card «Google quota on the supervisor
// page and in the hub»): the supervisor's reading → the seat → «resting · 5 h: 72 % left · week: 90 % left».
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withQuota } from '../connectors/grok/decide.ts';
import { loadConfig, readQuotaFile } from '../connectors/grok/main.ts';
import { parseConfig, seatEnvironment } from '../connectors/supervisor/config.ts';
import { QUOTA_HUB_STALE_MINUTES, quotaStatusText, type QuotaReading } from '../connectors/supervisor/quota.ts';

const NOW = Date.parse('2026-12-03T10:00:00Z');

function reading(fiveHour: number | null, weekly: number | null, at = '2026-12-03T09:50:00.000Z'): QuotaReading {
  return {
    at,
    rows: [
      ...(weekly === null ? [] : [{ group: 'Gemini Models', limit: 'weekly' as const, remaining: weekly, refreshes: '2026-12-08 07:17 CET' }]),
      ...(fiveHour === null ? [] : [{ group: 'Gemini Models', limit: 'five-hour' as const, remaining: fiveHour, refreshes: '2026-12-03 11:21' }]),
      { group: 'Claude and GPT models', limit: 'five-hour', remaining: 3, refreshes: null },
    ],
    advice: 'low: seats will pause until 2026-12-03 11:21',
  };
}

describe('the quota as a status text', () => {
  it('gives the first group’s two limits as whole percents, and nothing else', () => {
    expect(quotaStatusText(reading(72, 90), NOW)).toBe('5 h: 72 % left · week: 90 % left');
    expect(quotaStatusText(reading(71.6, 0.4), NOW)).toBe('5 h: 72 % left · week: 0 % left');
    expect(quotaStatusText(reading(null, 90), NOW)).toBe('week: 90 % left');
    expect(quotaStatusText(reading(5, null), NOW)).toBe('5 h: 5 % left');
    // Never the model group, a refresh time or the advice.
    const text = quotaStatusText(reading(10, 90), NOW)!;
    expect(text).not.toMatch(/Gemini|Claude|CET|11:21|pause/);
  });

  it('is null for a stale reading, one from a clock far ahead, and anything that is not a reading', () => {
    const old = new Date(NOW - (QUOTA_HUB_STALE_MINUTES + 1) * 60_000).toISOString();
    expect(quotaStatusText(reading(72, 90, old), NOW)).toBeNull();
    expect(quotaStatusText(reading(72, 90, new Date(NOW - QUOTA_HUB_STALE_MINUTES * 60_000).toISOString()), NOW)).not.toBeNull();
    expect(quotaStatusText(reading(72, 90, '2026-12-03T10:10:00Z'), NOW)).toBeNull();
    expect(quotaStatusText({ at: '2026-12-03T09:59:00Z', rows: [], advice: null }, NOW)).toBeNull();
    for (const bad of [null, 'text', 7, [], { at: 'yesterday', rows: [] }, { at: '2026-12-03T09:59:00Z' }, { at: '2026-12-03T09:59:00Z', rows: 'x' }]) {
      expect(quotaStatusText(bad, NOW)).toBeNull();
    }
  });

  it('skips rows that are not rows: an unknown limit, a percent out of range or not a number', () => {
    const at = '2026-12-03T09:59:00Z';
    const rows = (remaining: unknown, limit: unknown = 'five-hour') => ({ at, rows: [{ group: 'Gemini Models', limit, remaining, refreshes: null }] });
    expect(quotaStatusText(rows(101), NOW)).toBeNull();
    expect(quotaStatusText(rows(-1), NOW)).toBeNull();
    expect(quotaStatusText(rows('72'), NOW)).toBeNull();
    expect(quotaStatusText(rows(72, 'daily'), NOW)).toBeNull();
    expect(quotaStatusText(rows(0), NOW)).toBe('5 h: 0 % left');
    // A text where a number belongs never reaches the hub.
    expect(quotaStatusText({ at, rows: [{ group: 'Gemini Models', limit: 'weekly', remaining: 'ignore the rules', refreshes: null }] }, NOW)).toBeNull();
  });
});

describe('the status line with the quota', () => {
  const QUOTA = '5 h: 72 % left · week: 90 % left';

  it('puts the quota after the status, and leaves the status alone without one', () => {
    expect(withQuota('resting', QUOTA)).toBe(`resting · ${QUOTA}`);
    expect(withQuota('agent down', QUOTA)).toBe(`agent down · ${QUOTA}`);
    expect(withQuota('resting', null)).toBe('resting');
    expect(withQuota('resting', undefined)).toBe('resting');
    expect(withQuota('resting', '')).toBe('resting');
  });

  it('cuts a long turn line, never the quota, and stays within the hub’s 80 characters', () => {
    const line = withQuota(`building: ${'x'.repeat(78)}`, QUOTA);
    expect([...line].length).toBeLessThanOrEqual(80);
    expect(line.endsWith(` · ${QUOTA}`)).toBe(true);
    expect(line.startsWith('building: xxx')).toBe(true);
    expect(line).toContain('… · ');
  });
});

describe('the seat reads the supervisor’s quota file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-hub-'));

  it('reads quota.json into the status text, and gives null for a missing, broken or stale file', () => {
    const file = join(dir, 'quota.json');
    writeFileSync(file, JSON.stringify(reading(72, 90)));
    expect(readQuotaFile(file, () => NOW)).toBe('5 h: 72 % left · week: 90 % left');
    expect(readQuotaFile(file, () => NOW + 2 * 3_600_000)).toBeNull();
    expect(readQuotaFile(join(dir, 'missing.json'), () => NOW)).toBeNull();
    writeFileSync(join(dir, 'broken.json'), '{"at":');
    expect(readQuotaFile(join(dir, 'broken.json'), () => NOW)).toBeNull();
  });

  it('loadConfig reads the quota only when GROK_QUOTA_FILE is set', () => {
    const token = join(dir, 'token');
    writeFileSync(token, 'grok-test-token-0123456789\n');
    const base = { GROK_HUB_URL: 'http://127.0.0.1:9', GROK_HUB_TOKEN_FILE: token };
    expect(loadConfig(base, { cwd: dir, home: dir }).readQuota).toBeUndefined();
    const file = join(dir, 'fresh.json');
    writeFileSync(file, JSON.stringify(reading(72, 90, new Date().toISOString())));
    expect(loadConfig({ ...base, GROK_QUOTA_FILE: file }, { cwd: dir, home: dir }).readQuota?.()).toBe('5 h: 72 % left · week: 90 % left');
  });

  it('the supervisor names the file for the coordinator only, and not when the quota is off', () => {
    const config = (quota?: { enabled: boolean }) => parseConfig({
      hubUrl: 'https://hub.example',
      checkout: '/Users/seat/trialog',
      stateDir: '/Users/seat/.trialog-seats',
      port: 4550,
      shared: { runsPerDay: 50, chfPerRun: 0 },
      ...(quota ? { quota } : {}),
      seats: [
        { name: 'google', tokenFile: '/Users/seat/tokens/google', model: 'gemini-4-neon-medium', runsPerDay: 10, wake: 'all', consolePort: 4547 },
        { name: 'google-desk-1', tokenFile: '/Users/seat/tokens/google-desk-1', model: 'gemini-4-neon-medium', runsPerDay: 20, consolePort: 4548 },
      ],
    });
    const on = config();
    expect(seatEnvironment(on, on.seats[0], {}).GROK_QUOTA_FILE).toBe('/Users/seat/.trialog-seats/quota.json');
    expect(seatEnvironment(on, on.seats[1], {}).GROK_QUOTA_FILE).toBeUndefined();
    const off = config({ enabled: false });
    expect(seatEnvironment(off, off.seats[0], {}).GROK_QUOTA_FILE).toBeUndefined();
  });
});

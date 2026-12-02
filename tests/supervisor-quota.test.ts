import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig, type SupervisorConfig } from '../connectors/supervisor/config.ts';
import { PAGE } from '../connectors/supervisor/page.ts';
import { QUOTA_LOW_PERCENT, parseQuota, quotaAdvice, readQuota, type QuotaResult, type QuotaRow } from '../connectors/supervisor/quota.ts';
import { Supervisor } from '../connectors/supervisor/supervisor.ts';

const STANDIN = resolve('tests/fixtures/supervisor-seat-standin.mjs');

// The real output of `agy -p /usage`, 2 Dec 2026 (agy 1.5.22).
const SAMPLE = `Quota:
Gemini Models          Weekly Limit Remaining     70%   2026-12-08 07:17 CET
Gemini Models          Five Hour Limit Remaining  87%   2026-12-02 11:21 CET
Claude and GPT models  Weekly Limit Remaining     100%  1970-01-01 01:00 CET
Claude and GPT models  Five Hour Limit Remaining  100%  1970-01-01 01:00 CET
`;

function rows(fiveHour: number, weekly: number, refreshes: string | null = '2026-12-02 11:21 CET'): QuotaRow[] {
  return [
    { group: 'Gemini Models', limit: 'weekly', remaining: weekly, refreshes: '2026-12-08 07:17 CET' },
    { group: 'Gemini Models', limit: 'five-hour', remaining: fiveHour, refreshes },
    { group: 'Claude and GPT models', limit: 'five-hour', remaining: 0, refreshes: null },
  ];
}

describe('quota parser', () => {
  it('reads the piped form: ISO UTC refresh times become local time, tabs or spaces between the columns', () => {
    // What agy prints when its output is not a terminal (seen 2 Dec 2026): «…  76%  2026-12-02T10:21:36Z».
    const utc = (at: Date) => at.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    for (const gap of ['\t', '   ']) {
      const piped = ['Quota:', ['Gemini Models', 'Weekly Limit Remaining', '70%', '2026-12-08T06:17:00Z'].join(gap), ['Gemini Models', 'Five Hour Limit Remaining', '76%', '2026-12-02T10:21:36Z'].join(gap), ['Claude and GPT models', 'Weekly Limit Remaining', '100%', '1970-01-01T00:00:00Z'].join(gap), ''].join('\n');
      expect(parseQuota(piped, utc)).toEqual([
        { group: 'Gemini Models', limit: 'weekly', remaining: 70, refreshes: '2026-12-08 06:17 UTC' },
        { group: 'Gemini Models', limit: 'five-hour', remaining: 76, refreshes: '2026-12-02 10:21 UTC' },
        { group: 'Claude and GPT models', limit: 'weekly', remaining: 100, refreshes: null },
      ]);
    }
    expect(parseQuota('Gemini Models\tFive Hour Limit Remaining\t76%\t2026-12-02T10:21:36Z')[0].refreshes).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d$/);
    expect(parseQuota('Gemini Models\tFive Hour Limit Remaining\t76%\t2026-02-31T10:21:00Z')[0].refreshes).toBeNull();
    expect(parseQuota('Gemini Models   Five Hour Limit Remaining   76%   2026-13-45T99:99:99Z')[0].refreshes).toBeNull();
  });

  it('reads the four rows of the sample, with no refresh time for a 1970 date', () => {
    expect(parseQuota(SAMPLE)).toEqual([
      { group: 'Gemini Models', limit: 'weekly', remaining: 70, refreshes: '2026-12-08 07:17 CET' },
      { group: 'Gemini Models', limit: 'five-hour', remaining: 87, refreshes: '2026-12-02 11:21 CET' },
      { group: 'Claude and GPT models', limit: 'weekly', remaining: 100, refreshes: null },
      { group: 'Claude and GPT models', limit: 'five-hour', remaining: 100, refreshes: null },
    ]);
  });

  it('gives no row for garbage, an empty text, an unknown limit or a percent over 100', () => {
    expect(parseQuota('')).toEqual([]);
    expect(parseQuota('Error: not signed in\n{"code": 401}\n\u0000\u0001 87% of nothing')).toEqual([]);
    expect(parseQuota('Gemini Models   Daily Limit Remaining   50%   2026-12-02 11:21 CET')).toEqual([]);
    expect(parseQuota('Gemini Models   Weekly Limit Remaining   140%   2026-12-02 11:21 CET')).toEqual([]);
  });

  it('reads a 0 % line, skips lines around it, and drops a refresh text it does not know', () => {
    const text = 'warning: something else\r\n\u001b[1mGemini Models\u001b[0m   Five Hour Limit Remaining   0%   2026-12-02 11:21 CET\r\nGemini Models  Weekly Limit Remaining  12.5%  soon <b>\r\n';
    expect(parseQuota(text)).toEqual([
      { group: 'Gemini Models', limit: 'five-hour', remaining: 0, refreshes: '2026-12-02 11:21 CET' },
      { group: 'Gemini Models', limit: 'weekly', remaining: 12.5, refreshes: null },
    ]);
  });
});

describe('quota advice', () => {
  it('says nothing while both limits of the first group are at the threshold or above', () => {
    expect(quotaAdvice(parseQuota(SAMPLE))).toBeNull();
    expect(quotaAdvice(rows(QUOTA_LOW_PERCENT, QUOTA_LOW_PERCENT))).toBeNull();
    expect(quotaAdvice([])).toBeNull();
  });

  it('names a low or used-up five-hour limit with its refresh time, and a low weekly limit', () => {
    expect(quotaAdvice(rows(19, 70))).toBe('low: seats will pause until 2026-12-02 11:21 CET');
    expect(quotaAdvice(rows(0, 70))).toBe('used up until 2026-12-02 11:21 CET');
    expect(quotaAdvice(rows(0, 70, null))).toBe('used up');
    expect(quotaAdvice(rows(87, 19))).toBe('weekly limit low');
    expect(quotaAdvice(rows(87, 0))).toBe('weekly limit used up until 2026-12-08 07:17 CET');
    // Only the first group counts: the second group's 0 % in rows() changes nothing.
    expect(quotaAdvice(rows(87, 70))).toBeNull();
  });

  it('with a history, warns about the pace before the limit is low', () => {
    const fast = [{ at: '2026-12-02T08:00:00Z', rows: rows(90, 70) }, { at: '2026-12-02T08:15:00Z', rows: rows(60, 70) }];
    expect(quotaAdvice(rows(60, 70), fast)).toBe('at this pace the five-hour limit is used up in about 30 min');
    const slow = [{ at: '2026-12-02T08:00:00Z', rows: rows(90, 70) }, { at: '2026-12-02T08:15:00Z', rows: rows(87, 70) }];
    expect(quotaAdvice(rows(87, 70), slow)).toBeNull();
    // A new five-hour window (another refresh time) starts the pace again.
    const fresh = [{ at: '2026-12-02T08:00:00Z', rows: rows(90, 70, '2026-12-02 06:21 CET') }, { at: '2026-12-02T08:15:00Z', rows: rows(60, 70) }];
    expect(quotaAdvice(rows(60, 70), fresh)).toBeNull();
  });
});

describe('reading the quota', () => {
  const opts = { cwd: '/Users/seat/.trialog-seats', env: { HOME: '/Users/seat', PATH: '/usr/bin' } };

  it('runs <agent> -p /usage in the given folder and environment and parses the answer', async () => {
    const calls: unknown[] = [];
    const result = await readQuota('agy', { ...opts, run: async (...call) => { calls.push(call); return SAMPLE; } });
    expect(result.ok && result.rows).toHaveLength(4);
    expect(calls).toEqual([['agy', ['-p', '/usage'], { ...opts, timeoutMs: 30_000 }]]);
  });

  it('never throws and never passes on output or an error message', async () => {
    const reason = async (run: () => Promise<string>) => {
      const result = await readQuota('agy', { ...opts, timeoutMs: 2_000, run });
      return result.ok ? 'ok' : result.reason;
    };
    expect(await reason(async () => 'token=very-secret\n')).toBe('no quota lines in the output');
    expect(await reason(async () => { throw Object.assign(new Error('very-secret'), { killed: true, signal: 'SIGKILL' }); })).toBe('no answer within 2 s');
    expect(await reason(async () => { throw Object.assign(new Error('very-secret'), { code: 1 }); })).toBe('the agent exited with 1');
    expect(await reason(async () => { throw Object.assign(new Error('very-secret'), { code: 'ENOENT' }); })).toBe('could not run the agent (ENOENT)');
    expect(await reason(async () => { throw new Error('very-secret'); })).toBe('could not run the agent');
  });

  it('with the real runner: a missing command and a failing one give a reason, one that prints the sample gives rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quota-agent-'));
    const missing = await readQuota(join(dir, 'no-such-agent'), { cwd: dir, env: {}, timeoutMs: 5_000 });
    expect(missing).toEqual({ ok: false, reason: 'could not run the agent (ENOENT)' });
    // `node -p /usage` is a syntax error: exit 1, with the complaint on stderr.
    expect(await readQuota(process.execPath, { cwd: dir, env: {}, timeoutMs: 20_000 })).toEqual({ ok: false, reason: 'the agent exited with 1' });
    // A stand-in agent: answers only `-p /usage`, only in the given folder, and sees only the given environment.
    const agent = join(dir, 'agent.sh');
    writeFileSync(agent, `#!/bin/sh\n[ "$1 $2" = "-p /usage" ] && [ "$MARK" = "yes" ] && [ -z "$HOME" ] && [ -f agent.sh ] || exit 3\necho 'noise' >&2\ncat <<'END'\n${SAMPLE}END\n`, { mode: 0o755 });
    const good = await readQuota(agent, { cwd: dir, env: { MARK: 'yes', PATH: '/usr/bin:/bin' }, timeoutMs: 20_000 });
    expect(good).toEqual({ ok: true, rows: parseQuota(SAMPLE) });
    expect(await readQuota(agent, { cwd: dir, env: { PATH: '/usr/bin:/bin' }, timeoutMs: 20_000 })).toEqual({ ok: false, reason: 'the agent exited with 3' });
  });
});

describe('quota in the config', () => {
  const example = (quota?: unknown) => ({
    hubUrl: 'https://hub.example',
    checkout: '/Users/seat/trialog',
    stateDir: '/Users/seat/.trialog-seats',
    port: 4550,
    shared: { runsPerDay: 50, chfPerRun: 1 },
    ...(quota === undefined ? {} : { quota }),
    seats: [{ name: 'google', tokenFile: '/Users/seat/tokens/google', model: 'gemini-4-neon-medium', runsPerDay: 10, consolePort: 4547 }],
  });

  it('defaults to every 15 minutes, on', () => {
    expect(parseConfig(example()).quota).toEqual({ everyMinutes: 15, enabled: true });
    expect(parseConfig(example({ everyMinutes: 60 })).quota).toEqual({ everyMinutes: 60, enabled: true });
    expect(parseConfig(example({ enabled: false })).quota).toEqual({ everyMinutes: 15, enabled: false });
  });

  it('refuses an interval outside 5 to 240 minutes and a wrong type', () => {
    expect(() => parseConfig(example({ everyMinutes: 4 }))).toThrow(/quota\.everyMinutes/);
    expect(() => parseConfig(example({ everyMinutes: 241 }))).toThrow(/quota\.everyMinutes/);
    expect(() => parseConfig(example({ everyMinutes: 7.5 }))).toThrow(/quota\.everyMinutes/);
    expect(() => parseConfig(example({ enabled: 'yes' }))).toThrow(/quota\.enabled/);
    expect(() => parseConfig(example('off'))).toThrow(/quota must be an object/);
  });
});

describe('the supervisor, with a stand-in quota reader', () => {
  let sup: Supervisor | null = null;
  afterEach(async () => {
    await sup?.stop();
    sup = null;
  });

  function config(dir: string, enabled = true): SupervisorConfig {
    return {
      hubUrl: 'http://127.0.0.1:9',
      checkout: process.cwd(),
      stateDir: dir,
      port: 0,
      agent: 'agy',
      envFile: null,
      shared: { runsPerDay: 5, chfPerRun: 1 },
      quota: { everyMinutes: 15, enabled },
      update: { enabled: false, remote: 'origin', branch: 'playground', checkEveryMinutes: 60 },
      seats: [{ name: 'google', tokenFile: '/nowhere', model: 'gemini-4-neon-medium', runsPerDay: 10, wake: 'all', rooms: ['main'], consolePort: 4611, hubTools: true }],
    };
  }
  const seatCommand = () => ({ command: process.execPath, args: [STANDIN] });

  async function until(check: () => boolean, ms = 5_000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  it('reads at start, shows the reading in status and quota.json, and keeps the last good one when a read fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-quota-'));
    let next: QuotaResult = { ok: true, rows: parseQuota(SAMPLE) };
    let reads = 0;
    sup = new Supervisor(config(dir), { seatCommand, clock: () => new Date('2026-12-02T09:00:00Z'), readQuota: async () => { reads += 1; return next; } });
    await sup.start();
    await until(() => sup!.status().quota !== null);
    const first = sup.status().quota!;
    expect(first).toEqual({ at: '2026-12-02T09:00:00.000Z', rows: parseQuota(SAMPLE), advice: null });
    expect(sup.status().quotaError).toBeNull();
    const file = join(dir, 'quota.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(first);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // The page's /status carries it too.
    const pageKey = new URL(sup.pageUrl).searchParams.get('k')!;
    const status = await (await fetch(`http://127.0.0.1:${sup.port}/status`, { headers: { 'X-Page-Key': pageKey } })).json();
    expect(status.quota).toEqual(first);

    next = { ok: false, reason: 'no answer within 30 s' };
    await sup.refreshQuota();
    expect(reads).toBe(2);
    expect(sup.status().quota).toEqual(first);
    expect(sup.status().quotaError).toBe('no answer within 30 s');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(first);

    next = { ok: true, rows: rows(10, 70) };
    await sup.refreshQuota();
    expect(sup.status()).toMatchObject({ quotaError: null, quota: { advice: 'low: seats will pause until 2026-12-02 11:21 CET' } });
    expect(JSON.parse(readFileSync(file, 'utf8')).rows[1].remaining).toBe(10);
  });

  it('never starts a read while another one runs, and survives a reader that throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-quota-'));
    let reads = 0;
    let release: (r: QuotaResult) => void = () => undefined;
    sup = new Supervisor(config(dir), {
      seatCommand,
      readQuota: () => {
        reads += 1;
        if (reads === 2) throw new Error('very-secret');
        return new Promise<QuotaResult>((done) => { release = done; });
      },
    });
    await sup.start();
    const again = sup.refreshQuota();
    void sup.refreshQuota();
    expect(reads).toBe(1);
    release({ ok: true, rows: parseQuota(SAMPLE) });
    await again;
    expect(sup.status().quota?.rows).toHaveLength(4);
    await sup.refreshQuota();
    expect(reads).toBe(2);
    expect(sup.status().quotaError).toBe('the quota reader failed');
    expect(sup.status().quota?.rows).toHaveLength(4);
  });

  it('reads nothing when the quota is turned off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-quota-'));
    let reads = 0;
    sup = new Supervisor(config(dir, false), { seatCommand, readQuota: async () => { reads += 1; return { ok: true, rows: parseQuota(SAMPLE) }; } });
    await sup.start();
    await new Promise((r) => setTimeout(r, 100));
    expect(reads).toBe(0);
    expect(sup.status()).toMatchObject({ quota: null, quotaError: null });
    expect(() => statSync(join(dir, 'quota.json'))).toThrow();
  });
});

describe('the page', () => {
  it('has the quota block above the seats and nothing from outside', () => {
    expect(PAGE.indexOf('id="quota"')).toBeGreaterThan(0);
    expect(PAGE.indexOf('id="quota"')).toBeLessThan(PAGE.indexOf('<table>'));
    expect(PAGE).toContain('quota: unknown');
    expect(PAGE).not.toMatch(/https?:\/\//);
  });
});

import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../connectors/grok/main.ts';
import { decideUsage, isAgyCommand, parseUsage, planPauseNote, spawnUsage } from '../connectors/grok/usage.ts';

const FIVE = 'Gemini Models  Five Hour Limit Remaining  87%  2026-12-02 11:21 CET';
const FIVE_NONE = 'Gemini Models  Five Hour Limit Remaining  0%  2026-12-02 11:21 CET';
const WEEK_NONE = 'Gemini Models  Weekly Limit Remaining  0%  2026-12-07 08:00 CET';
const BEFORE = Date.parse('2026-12-02T10:00:00.000Z');
const AT_FIVE = Date.parse('2026-12-02T10:21:00.000Z');
const AT_WEEK = Date.parse('2026-12-07T07:00:00.000Z');

describe('agy /usage', () => {
  it('reads a remaining percent and its refresh', () => {
    expect(parseUsage(FIVE)).toEqual({
      ok: true,
      limits: [{ group: 'gemini models', remaining: 87, refreshAt: AT_FIVE, refreshText: '2026-12-02 11:21 CET' }],
    });
    expect(decideUsage(FIVE, 0, BEFORE)).toEqual({ parsed: true, pause: null });
    expect(decideUsage(`${FIVE}\n`, 0, BEFORE).parsed).toBe(true);
  });

  it('pauses at 0% until that line\'s refresh', () => {
    const decision = decideUsage(FIVE_NONE, 0, BEFORE);
    expect(decision).toEqual({
      parsed: true,
      pause: { until: AT_FIVE, refreshText: '2026-12-02 11:21 CET' },
    });
    expect(decideUsage('Gemini Models  Five Hour Limit Remaining  0.0%  2026-12-02 11:21 CET', 0, BEFORE)).toEqual(decision);
    expect(decideUsage(FIVE_NONE, 0, AT_FIVE)).toEqual({ parsed: true, pause: null });
    expect(decideUsage(FIVE_NONE, 0, AT_FIVE + 1000)).toEqual({ parsed: true, pause: null });
  });

  it('uses the latest refresh when two limits are at 0%', () => {
    const both = `${FIVE_NONE}\n${WEEK_NONE}`;
    expect(decideUsage(both, 0, BEFORE)).toEqual({
      parsed: true,
      pause: { until: AT_WEEK, refreshText: '2026-12-07 08:00 CET' },
    });
    const weeklyLeft = `${FIVE_NONE}\nGemini Models  Weekly Limit Remaining  12%  2026-12-07 08:00 CET`;
    expect(decideUsage(weeklyLeft, 0, BEFORE)).toEqual({
      parsed: true,
      pause: { until: AT_FIVE, refreshText: '2026-12-02 11:21 CET' },
    });
    expect(decideUsage(`${FIVE}\nGemini Models  Weekly Limit Remaining  40%  2026-12-07 08:00 CEST`, 0, BEFORE)).toEqual({
      parsed: true,
      pause: null,
    });
  });

  it('strips ANSI colour codes before reading a limit', () => {
    const coloured = 'Gemini Models  Five Hour Limit Remaining  0\u001b[0m%  \u001b[32m2026-12-02 11:21 CET\u001b[0m';
    expect(decideUsage(coloured, 0, BEFORE)).toEqual({
      parsed: true,
      pause: { until: AT_FIVE, refreshText: '2026-12-02 11:21 CET' },
    });
    expect(decideUsage('\u001b[31m0%\u001b[0m', 0, BEFORE)).toEqual({ parsed: false });
  });

  it('reads the ISO UTC refresh agy prints when its output is piped', () => {
    const piped = 'Gemini Models   Five Hour Limit Remaining   0%   2026-12-02T10:21:36Z';
    expect(decideUsage(piped, 0, BEFORE)).toEqual({
      parsed: true,
      pause: { until: Date.parse('2026-12-02T10:21:36.000Z'), refreshText: '2026-12-02T10:21:36Z' },
    });
    expect(decideUsage('Gemini Models   Five Hour Limit Remaining   76%   2026-12-02T10:21:36Z', 0, BEFORE)).toEqual({ parsed: true, pause: null });
    expect(decideUsage('Gemini Models  Weekly Limit Remaining  0%  2026-12-07T08:00:00+01:00', 0, BEFORE)).toEqual({
      parsed: true,
      pause: { until: AT_WEEK, refreshText: '2026-12-07T08:00:00+01:00' },
    });
  });

  it('ignores a limit of another model group', () => {
    const other = 'Claude and GPT models  Weekly Limit Remaining  0%  2026-12-08 07:17 CET';
    expect(decideUsage(`${FIVE}
${other}`, 0, BEFORE)).toEqual({ parsed: true, pause: null });
    expect(decideUsage(`${FIVE}
Claude and GPT models · Weekly  0%  2026-12-08 07:17 CET`, 0, BEFORE)).toEqual({ parsed: true, pause: null });
    expect(decideUsage(`${FIVE_NONE}
${other}`, 0, BEFORE)).toEqual({
      parsed: true,
      pause: { until: AT_FIVE, refreshText: '2026-12-02 11:21 CET' },
    });
  });

  it('does not pause on garbage, an error sentence, or a failed command', () => {
    for (const text of [
      '',
      '   \n',
      'quota exceeded',
      'RESOURCE_EXHAUSTED: quota exceeded\nYou have reached your quota',
      '0%',
      '%%%',
      'not a reading',
      'Gemini Models  Five Hour Limit Remaining  0%  soon',
      'Gemini Models  Five Hour Limit Remaining  0%  2026-12-02 11:21 PST',
      'Gemini Models  Five Hour Limit Remaining  0%  2026-12-02 11:21 Zurich',
      'Gemini Models  Five Hour Limit Remaining  0%  2026-12-02 11:21 CETX',
      'Gemini Models  Five Hour Limit Remaining  0%  2026-02-31 11:21 CET',
      'Gemini Models  Five Hour Limit Remaining  101%  2026-12-02 11:21 CET',
    ]) {
      expect(parseUsage(text), text).toEqual({ ok: false });
      expect(decideUsage(text, 0, BEFORE).parsed, text).toBe(false);
    }
    expect(decideUsage(FIVE_NONE, 1, BEFORE)).toEqual({ parsed: false });
    expect(decideUsage(FIVE_NONE, null, BEFORE)).toEqual({ parsed: false });
    expect(decideUsage(FIVE_NONE, 0, BEFORE).parsed).toBe(true);
    const withJunk = `Model  Limit  Remaining  Refresh\n${FIVE_NONE}\nquota exceeded\n`;
    expect(decideUsage(withJunk, 0, BEFORE)).toEqual({
      parsed: true,
      pause: { until: AT_FIVE, refreshText: '2026-12-02 11:21 CET' },
    });
  });

  it('reads CEST and a numeric offset, and keeps a padded line', () => {
    expect(decideUsage('Gemini Models  Five Hour Limit Remaining  0%  2026-07-02 11:21 CEST', 0, Date.parse('2026-07-02T00:00:00.000Z'))).toEqual({
      parsed: true,
      pause: { until: Date.parse('2026-07-02T09:21:00.000Z'), refreshText: '2026-07-02 11:21 CEST' },
    });
    const plus = parseUsage('Gemini Models  Five Hour Limit Remaining  87%  2026-12-02 11:21 +01:00');
    expect(plus.ok && plus.limits[0]?.refreshAt).toBe(AT_FIVE);
    expect(plus.ok && plus.limits[0]?.remaining).toBe(87);
    expect(parseUsage('Gemini Models  Five Hour Limit Remaining  87%  2026-12-02  11:21   CET')).toEqual(parseUsage(FIVE));
    expect(planPauseNote('2026-12-02 11:21 CET')).toBe(
      "The plan quota is used up until 2026-12-02 11:21 CET, so I'll answer after that. The message is read and kept.",
    );
  });

  it('treats only the agy binary as a plan reading', () => {
    expect(isAgyCommand('agy')).toBe(true);
    expect(isAgyCommand('/usr/local/bin/agy')).toBe(true);
    expect(isAgyCommand('node')).toBe(false);
    expect(isAgyCommand('agy-extra')).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), 'grok-usage-'));
    const file = join(dir, 'token');
    writeFileSync(file, 'grok-connector-test-token\n');
    const base = { GROK_HUB_URL: 'http://127.0.0.1:9', GROK_HUB_TOKEN_FILE: file };
    const paths = { cwd: dir, home: dir };
    expect(typeof loadConfig(base, paths).readUsage).toBe('function');
    expect(typeof loadConfig({ ...base, GROK_AGENT: '/usr/local/bin/agy --model gemini-4-neon-medium acp' }, paths).readUsage).toBe('function');
    expect(loadConfig({ ...base, GROK_AGENT: 'node standin.js' }, paths).readUsage).toBeUndefined();
  });

  it('runs agy -p /usage and does not pause when the command fails or hangs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-usage-bin-'));
    const ok = join(dir, 'ok');
    writeFileSync(ok, `#!${process.execPath}\nif (process.argv[2] !== '-p' || process.argv[3] !== '/usage') process.exit(2);\nprocess.stdout.write(${JSON.stringify(`${FIVE}\n`)});\n`);
    chmodSync(ok, 0o755);
    const printed = await spawnUsage(ok, process.env, 3000);
    expect(printed.code).toBe(0);
    expect(decideUsage(printed.stdout, printed.code, BEFORE)).toEqual({ parsed: true, pause: null });

    const fail = join(dir, 'fail');
    writeFileSync(fail, `#!${process.execPath}\nprocess.stdout.write('RESOURCE_EXHAUSTED: quota exceeded\\n');\nprocess.stderr.write('quota reached\\n');\nprocess.exit(1);\n`);
    chmodSync(fail, 0o755);
    const failed = await spawnUsage(fail, process.env, 3000);
    expect(failed.code).toBe(1);
    expect(decideUsage(failed.stdout, failed.code, BEFORE)).toEqual({ parsed: false });

    const hang = join(dir, 'hang');
    writeFileSync(hang, `#!${process.execPath}\nsetTimeout(() => {}, 30_000);\n`);
    chmodSync(hang, 0o755);
    const started = Date.now();
    const hung = await spawnUsage(hang, process.env, 300);
    expect(hung.code).toBeNull();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(decideUsage(hung.stdout, hung.code, BEFORE)).toEqual({ parsed: false });

    const missing = await spawnUsage(join(dir, 'missing'), process.env, 1000);
    expect(missing.code).toBeNull();
  });
});

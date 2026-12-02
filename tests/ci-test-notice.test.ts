import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain script without types
import { testNotice } from '../scripts/ci-test-notice.js';

const script = path.resolve(__dirname, '../scripts/ci-test-notice.js');
let dir = '';
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'ci-test-notice-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function report(over: Record<string, unknown> = {}) {
  return {
    numTotalTestSuites: 2,
    numPassedTestSuites: 2,
    numFailedTestSuites: 0,
    numTotalTests: 12,
    numPassedTests: 12,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    startTime: 1_000_000,
    success: true,
    testResults: [
      { name: 'a.test.ts', status: 'passed', startTime: 1_000_100, endTime: 1_004_000 },
      { name: 'b.test.ts', status: 'passed', startTime: 1_000_200, endTime: 1_041_400 },
    ],
    ...over,
  };
}

function run(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

test('a green run: tests, files and seconds', () => {
  expect(testNotice(report())).toBe('12 tests passed in 2 files · 41 s');
});

test('one test in one file reads right, skipped tests are named', () => {
  const one = report({ numPassedTests: 1, numPendingTests: 2, numTodoTests: 1, testResults: [{ endTime: 1_002_000 }] });
  expect(testNotice(one)).toBe('1 test passed in 1 file · 3 skipped · 2 s');
});

test('a red run leads with what failed, also when a whole file failed without a failed test', () => {
  expect(testNotice(report({ numPassedTests: 10, numFailedTests: 2, numFailedTestSuites: 1 }))).toBe(
    '2 tests failed in 1 file · 10 passed · 41 s',
  );
  expect(testNotice(report({ numPassedTests: 5, numFailedTestSuites: 1 }))).toBe('0 tests failed in 1 file · 5 passed · 41 s');
});

test('odd numbers count as zero and a missing time is left out', () => {
  expect(testNotice(report({ numPassedTests: -3, startTime: 'soon' }))).toBe('0 tests passed in 2 files');
  expect(testNotice(report({ numPendingTests: 1.5 }))).toBe('12 tests passed in 2 files · 41 s');
});

test('not a vitest report: nothing', () => {
  for (const v of [null, 7, 'x', [], {}, { testResults: 'many' }]) expect(testNotice(v)).toBe('');
});

test('the script prints a notice for a green report and an error for a red one, and exits 0 both times', () => {
  const green = path.join(dir, 'green.json');
  writeFileSync(green, JSON.stringify(report()));
  let r = run([green]);
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe('::notice title=Tests::12 tests passed in 2 files · 41 s');

  const red = path.join(dir, 'red.json');
  writeFileSync(red, JSON.stringify(report({ numPassedTests: 11, numFailedTests: 1, numFailedTestSuites: 1 })));
  r = run([red]);
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe('::error title=Tests::1 test failed in 1 file · 11 passed · 41 s');
});

test('no report, a broken one, or no argument: a warning or the usage, never a failed job', () => {
  let r = run([path.join(dir, 'missing.json')]);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('::warning title=Tests::no test report to count');

  const broken = path.join(dir, 'broken.json');
  writeFileSync(broken, '{"testResults": [');
  r = run([broken]);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('::warning title=Tests::');

  r = run([]);
  expect(r.status).toBe(0);
  expect(r.stdout).toBe('');
  expect(r.stderr).toContain('usage:');
});

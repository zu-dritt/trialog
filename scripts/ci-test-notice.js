#!/usr/bin/env node
// Prints one GitHub Actions notice with the test totals of a vitest run.
//
//   node scripts/ci-test-notice.js <vitest json report>
//
// Why: a green check says only «success». A reviewer who reads the checks through the hub
// (`pull_request`) should see how much ran: «1234 tests passed in 98 files · 41 s». GitHub keeps
// the notice as an annotation of the check, which anyone can read.
//
// It never fails the job: the test step has already said whether the tests passed. With no
// report, or one it can't read, it says so in a warning and exits 0.
//
// No dependencies.

import { readFileSync } from 'node:fs';

const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The one line for a report, or '' when it isn't a vitest report. */
export function testNotice(report) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.testResults)) return '';
  const files = report.testResults.length;
  const passed = count(report.numPassedTests);
  const failed = count(report.numFailedTests);
  const skipped = count(report.numPendingTests) + count(report.numTodoTests);
  const failedFiles = count(report.numFailedTestSuites);
  let end = 0;
  for (const f of report.testResults) if (f && Number.isFinite(f.endTime) && f.endTime > end) end = f.endTime;
  const seconds = Number.isFinite(report.startTime) && end > report.startTime ? Math.round((end - report.startTime) / 1000) : null;

  const parts = [];
  if (failed > 0 || failedFiles > 0) {
    // A file can fail as a whole (a hook, an import) with no failed test in it.
    parts.push(`${plural(failed, 'test')} failed in ${plural(failedFiles, 'file')}`);
    parts.push(`${passed} passed`);
  } else {
    parts.push(`${plural(passed, 'test')} passed in ${plural(files, 'file')}`);
  }
  if (skipped > 0) parts.push(`${skipped} skipped`);
  if (seconds !== null) parts.push(`${seconds} s`);
  return parts.join(' · ');
}

function main() {
  const file = process.argv[2];
  if (!file || process.argv.length > 3) {
    console.error('usage: node scripts/ci-test-notice.js <vitest json report>');
    return;
  }
  let line = '';
  try {
    line = testNotice(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    line = '';
  }
  if (!line) {
    console.log('::warning title=Tests::no test report to count (the test step may have stopped early)');
    return;
  }
  const failed = /\bfailed\b/.test(line);
  console.log(`::${failed ? 'error' : 'notice'} title=Tests::${line}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();

// The Playground's build number only goes up (1 Dec: the hub announced «build 190 (was 279)» after an
// older pull request merged). It is the count of commits on playground up to the deployed SHA; the
// pull request number is shown beside it as «PR n».
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildLabel, prLabel } from '../lib/build';
import { deployNoticeSettings, deployNoticeText, noticed } from '../lib/deploy-notice';

const script = path.resolve(__dirname, '../scripts/playground-deploy.js');
type Git = (args: string[]) => { status: number | null; stdout: string };
interface DeployModule {
  buildNumberOf(sha: string, run?: Git): string;
  deployArgs(input: { sha: string; message: string; build?: string; env?: Record<string, string> }): string[];
  assertPreviewDeployArgs(args: string[], secrets?: string[]): void;
}
const deployModule = () => import(/* @vite-ignore */ script) as Promise<DeployModule>;
const SHA = 'a'.repeat(40);
const A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const B = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890';
const REPO = 'zu-dritt/trialog';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1', HOME: cwd },
  }).trim();
}

test('the build is the commit count: an older pull request merged later still raises it', async () => {
  const { buildNumberOf } = await deployModule();
  const dir = mkdtempSync(path.join(tmpdir(), 'trialog-build-'));
  try {
    git(dir, 'init', '-q', '-b', 'playground');
    const builds: string[] = [];
    for (const title of ['Newest work (#279)', 'Older work, merged late (#190)', 'Another (#264)']) {
      writeFileSync(path.join(dir, 'f.txt'), title);
      git(dir, 'add', 'f.txt');
      git(dir, 'commit', '-q', '-m', title);
      const sha = git(dir, 'rev-parse', 'HEAD');
      builds.push(buildNumberOf(sha, (args) => {
        try { return { status: 0, stdout: git(dir, ...args) }; } catch { return { status: 1, stdout: '' }; }
      }));
    }
    assert.deepEqual(builds, ['1', '2', '3'], 'up by one per merge, whatever the PR number');

    // A shallow checkout counts too few: no build number, and the deploy refuses.
    const shallow = mkdtempSync(path.join(tmpdir(), 'trialog-shallow-'));
    try {
      git(shallow, 'clone', '-q', '--depth', '1', `file://${dir}`, 'c');
      const clone = path.join(shallow, 'c');
      assert.equal(buildNumberOf(git(clone, 'rev-parse', 'HEAD'), (args) => ({ status: 0, stdout: git(clone, ...args) })), '');
    } finally { rmSync(shallow, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('buildNumberOf refuses what it can\'t trust', async () => {
  const { buildNumberOf } = await deployModule();
  const fake = (shallow: string, count: string, status = 0): Git => (args) => (args[0] === 'rev-parse' ? { status: 0, stdout: `${shallow}\n` } : { status, stdout: `${count}\n` });
  assert.equal(buildNumberOf(SHA, fake('false', '285')), '285');
  assert.equal(buildNumberOf(SHA, fake('true', '285')), '', 'shallow');
  assert.equal(buildNumberOf(SHA, fake('false', '285', 128)), '', 'git failed');
  assert.equal(buildNumberOf(SHA, fake('false', '0')), '');
  assert.equal(buildNumberOf(SHA, fake('false', 'abc')), '');
});

test('the deploy passes the build as a build env, and run() refuses without one before deploying', async () => {
  const { deployArgs, assertPreviewDeployArgs } = await deployModule();
  const args = deployArgs({ sha: SHA, message: 'Older work (#190)', build: '285', env: {} });
  const at = args.indexOf('TRIALOG_BUILD_NUMBER=285');
  assert.ok(at > 0 && args[at - 1] === '--build-env');
  assert.doesNotThrow(() => assertPreviewDeployArgs(args));
  for (const build of ['', '0', 'abc', '12;rm']) {
    assert.equal(deployArgs({ sha: SHA, message: 'x (#1)', build, env: {} }).some((a) => a.startsWith('TRIALOG_BUILD_NUMBER=')), false, build);
  }
  const source = readFileSync(script, 'utf8');
  const runBody = source.slice(source.indexOf('async function run()'), source.indexOf('async function command('));
  assert.ok(runBody.indexOf('buildNumberOf(sha)') > 0);
  assert.ok(runBody.indexOf('buildNumberOf(sha)') < runBody.indexOf('deployArgs('));
  assert.match(runBody, /if \(!build\) refuse\(/);
  // next.config.ts: the deploy's build wins; elsewhere the pull request number, as before.
  const config = readFileSync(path.resolve(__dirname, '../next.config.ts'), 'utf8');
  assert.match(config, /const buildNumber = process\.env\.TRIALOG_BUILD_NUMBER \|\| pullRequest;/);
  assert.match(config, /TRIALOG_PR_NUMBER: pullRequest/);
});

test('the footer and the notice show the PR beside the build, once', () => {
  assert.equal(buildLabel('v0.3', '285', '190'), 'Trialog v0.3 · build 285 · PR 190');
  assert.equal(buildLabel('v0.3', '190', '190'), 'Trialog v0.3 · build 190', 'the live hub: the build is the PR');
  assert.equal(buildLabel('v0.3', '285'), 'Trialog v0.3 · build 285');
  assert.equal(prLabel('285', ''), '');
  const first = deployNoticeText(A, null, REPO, { version: 'v0.3', build: '279' });
  const next = deployNoticeText(B, first, REPO, { version: 'v0.3', build: '285', pr: '190' });
  assert.equal(next, `Playground now on Trialog v0.3 · build 285 (was build 279) · PR 190 · b2c3d4e: https://github.com/${REPO}/compare/${A}...${B}`);
  assert.deepEqual(noticed(next!), { commit: B, build: '285' });
  const short = next!.split(': ')[0] + ': no link';
  assert.deepEqual(noticed(short), { commit: 'b2c3d4e', build: '285' }, 'the short commit after «PR n»');
  assert.equal(deployNoticeSettings({ VERCEL_GIT_COMMIT_SHA: A }, { version: 'v0.3', build: '285', pr: '190' }).pr, '190');
  assert.equal(deployNoticeSettings({ VERCEL_GIT_COMMIT_SHA: A }, { version: 'v0.3', build: '285', pr: 'x' }).pr, '');
});

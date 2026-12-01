import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const script = path.resolve(__dirname, '../scripts/playground-deploy.js');
const root = path.resolve(__dirname, '..');
const ROSTER = 'grok:agent,claude:agent,david:human:Orchestrator,google:agent,grok-desk-1:agent,grok-desk-2:agent,google-desk-1:agent,google-desk-2:agent';
const FOUR_SEATS = 'grok:agent,claude:agent,david:human:Orchestrator,google:agent';
const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const PROJECT = 'prj_OaADmuvCS4WS2bwxWbPipBtVHGRJ';
const ORG = 'team_F63KdIdIzcZd7AGn8hTQtxJi';
const SUBJECT = 'Ship the badge (#2203)';
const SECRET = 'SENTINEL-KEY-MATERIAL-0123456789';
const PEM = '-----BEGIN PRIVATE KEY-----\nLINE-OF-KEY-MATERIAL\n-----END PRIVATE KEY-----';

const SEAT_TOKENS = ['GROK_TOKEN', 'CLAUDE_TOKEN', 'DAVID_TOKEN', 'GOOGLE_TOKEN', 'GROK_DESK_1_TOKEN', 'GROK_DESK_2_TOKEN', 'GOOGLE_DESK_1_TOKEN', 'GOOGLE_DESK_2_TOKEN'];
const SECRET_ENV = ['VERCEL_TOKEN', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'PARTICIPANTS', 'PLAYGROUND_AUTODEPLOY', 'INPUT_SHA', 'INPUT_ACTION', 'GITHUB_TOKEN', ...SEAT_TOKENS];

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SECRET_ENV) delete base[key];
  return { ...base, ...extra };
}

function run(args: string[], options: { input?: string; env?: Record<string, string>; cwd?: string } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? root,
    encoding: 'utf8',
    input: options.input,
    env: env(options.env),
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, text: `${result.stdout}${result.stderr}` };
}

function store(body: string): string {
  return `const SCHEMA = [\n  \`${body}\`,\n];\nexport const SCHEMA_SQL = SCHEMA.join(';\\n\\n') + ';\\n';\n`;
}

function shared(pattern = '/^[a-z]+$/'): string {
  return `export const NAME_PATTERN = ${pattern};\nexport const MAIN_ROOM = 'main';\nexport const MAX_ATTACHMENT_BYTES = 4;\n`;
}

function verdict(files: string[], before = store('CREATE TABLE t (id INT)'), after = before, sharedBefore = shared(), sharedAfter = sharedBefore) {
  return run(['schema-verdict'], { input: JSON.stringify({ files, storeBefore: before, storeAfter: after, sharedBefore, sharedAfter }) });
}

function deployment(overrides: Record<string, unknown> = {}) {
  return {
    readyState: 'READY',
    target: null,
    projectId: PROJECT,
    team: { id: ORG },
    meta: {
      githubCommitRef: 'playground',
      githubCommitSha: SHA,
      gitCommitSha: SHA,
      githubCommitOrg: 'zu-dritt',
      githubCommitRepo: 'trialog',
      githubCommitMessage: SUBJECT,
    },
    env: ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'PARTICIPANTS', 'VERCEL_GIT_COMMIT_SHA', 'VERCEL_GIT_COMMIT_MESSAGE'],
    build: { env: ['VERCEL_GIT_COMMIT_SHA', 'VERCEL_GIT_COMMIT_MESSAGE'] },
    ...overrides,
  };
}

function pull(overrides: { env?: Record<string, string>; buildEnv?: Record<string, string> } = {}) {
  return {
    env: {
      APNS_KEY_ID: 'KEYIDVALUE1',
      APNS_TEAM_ID: 'TEAMIDVALUE',
      APNS_KEY_P8: PEM,
      PARTICIPANTS: ROSTER,
      VERCEL_GIT_COMMIT_SHA: SHA,
      VERCEL_GIT_COMMIT_MESSAGE: SUBJECT,
      ...overrides.env,
    },
    buildEnv: {
      VERCEL_GIT_COMMIT_SHA: SHA,
      VERCEL_GIT_COMMIT_MESSAGE: SUBJECT,
      PARTICIPANTS: 'project-roster-not-the-inject',
      ...overrides.buildEnv,
    },
  };
}

function preAlias(body: unknown) {
  return run(['pre-alias-verdict'], { input: JSON.stringify(body) });
}

test('a push does not deploy unless PLAYGROUND_AUTODEPLOY is exactly true', () => {
  for (const autodeploy of ['', 'false', 'True', 'yes', '1']) {
    const skipped = run(['gate'], { env: { EVENT_NAME: 'push', PLAYGROUND_AUTODEPLOY: autodeploy, GITHUB_OUTPUT: '' } });
    assert.equal(skipped.status, 0, skipped.text);
    assert.match(skipped.stdout, /^skip: PLAYGROUND_AUTODEPLOY is not true, so this push does not deploy Playground\n$/);
  }
  const output = path.join(tmpdir(), `playground-gate-${process.pid}.txt`);
  writeFileSync(output, '');
  const go = run(['gate'], { env: { EVENT_NAME: 'push', PLAYGROUND_AUTODEPLOY: 'true', GITHUB_OUTPUT: output } });
  assert.equal(go.stdout, '');
  assert.equal(readFileSync(output, 'utf8'), 'deploy=true\n');
  const manual = run(['gate'], { env: { EVENT_NAME: 'workflow_dispatch', PLAYGROUND_AUTODEPLOY: '', GITHUB_OUTPUT: output } });
  assert.equal(manual.stdout, '');
  assert.match(readFileSync(output, 'utf8'), /deploy=true\n$/);
  rmSync(output);
});

test('run stops before any deploy when the off switch is not true', () => {
  const skipped = run(['run'], { env: { EVENT_NAME: 'push', PLAYGROUND_AUTODEPLOY: '' } });
  assert.equal(skipped.status, 0, skipped.text);
  assert.match(skipped.stdout, /^skip: PLAYGROUND_AUTODEPLOY is not true, so this push does not deploy Playground\n$/);
  assert.equal(skipped.text.includes('vercel: deploying'), false);
});

test('a branch name is refused, and a named SHA on the wrong ref is refused before deploy', () => {
  const branch = run(['run'], {
    env: {
      EVENT_NAME: 'workflow_dispatch',
      INPUT_SHA: 'playground',
      INPUT_ACTION: 'rollback',
      GITHUB_REF: 'refs/heads/playground',
      GITHUB_REPOSITORY: 'zu-dritt/trialog',
    },
  });
  assert.equal(branch.status, 1, branch.text);
  assert.match(branch.stderr, /exact 40-character SHA, not a branch name/);
  assert.equal(branch.text.includes('vercel: deploying'), false);
  assert.equal(branch.text.includes(ROSTER), false);

  const wrongRef = run(['run'], { env: { EVENT_NAME: 'push', PLAYGROUND_AUTODEPLOY: 'true', GITHUB_REF: 'refs/heads/feature' } });
  assert.equal(wrongRef.status, 1, wrongRef.text);
  assert.match(wrongRef.stderr, /refs\/heads\/playground/);
  assert.equal(wrongRef.text.includes('vercel: deploying'), false);
});

test('deploy arguments are preview-only, carry the commit subject, and leave secrets off argv', () => {
  const printed = run(['print-deploy-args'], {
    input: JSON.stringify({ sha: SHA, message: SUBJECT }),
    env: { APNS_KEY_P8: SECRET, VERCEL_TOKEN: SECRET, PARTICIPANTS: ROSTER },
  });
  assert.equal(printed.status, 0, printed.text);
  assert.equal(printed.text.includes(SECRET), false);
  assert.equal(printed.text.includes(ROSTER), false);
  const args = JSON.parse(printed.stdout) as string[];
  assert.equal(args.includes('--prod'), false);
  assert.equal(args.includes('--production'), false);
  assert.equal(args[args.indexOf('--environment') + 1], 'preview');
  assert.ok(args.includes('githubCommitRef=playground'));
  assert.ok(args.includes(`githubCommitSha=${SHA}`));
  assert.ok(args.includes(`gitCommitSha=${SHA}`));
  assert.ok(args.includes(`githubCommitMessage=${SUBJECT}`));
  assert.ok(args.includes('githubCommitOrg=zu-dritt'));
  assert.ok(args.includes('githubCommitRepo=trialog'));
  for (const name of ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'PARTICIPANTS']) {
    assert.ok(args.includes(name));
    assert.equal(args.some((arg) => arg.startsWith(`${name}=`)), false);
  }
  assert.ok(args.includes('HUB_NAME=Trialog Playground'));
  assert.ok(args.includes('--build-env') && args.includes('--env'));
  assert.equal(args.includes('REFEREE_TOKEN'), false);

  const leaked = run(['print-deploy-args'], {
    input: JSON.stringify({ sha: SHA, message: `note ${SECRET}` }),
    env: { VERCEL_TOKEN: SECRET },
  });
  assert.equal(leaked.status, 1, leaked.text);
  assert.equal(leaked.text.includes(SECRET), false);

  const link = JSON.parse(run(['print-link-args']).stdout) as string[];
  assert.deepEqual(link, ['link', '--yes', '--scope', 'amberleaf', '--project', 'collab-hub']);
  const alias = JSON.parse(run(['print-alias-args', 'https://collab-hub-abc123.vercel.app']).stdout) as string[];
  assert.deepEqual(alias, ['alias', 'set', 'https://collab-hub-abc123.vercel.app', 'collab-hub-git-playground-amberleaf.vercel.app', '--scope', 'amberleaf']);
  const itself = run(['print-alias-args', 'https://collab-hub-git-playground-amberleaf.vercel.app']);
  assert.equal(itself.status, 1, itself.text);
});

test('matching org and project skip link, a different id refuses, and absent ids do not still link', () => {
  const bin = mkdtempSync(path.join(tmpdir(), 'trialog-vercel-stub-'));
  const marker = path.join(bin, 'called');
  const stub = path.join(bin, 'vercel');
  writeFileSync(stub, `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' ') + '\\n');\n`);
  chmodSync(stub, 0o755);
  const token = 'SENTINEL-KEY-MATERIAL-0123456789';

  function plan(ids: { org?: string; project?: string }) {
    const extra: Record<string, string> = {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      VERCEL_TOKEN: token,
    };
    if (ids.org !== undefined) extra.VERCEL_ORG_ID = ids.org;
    if (ids.project !== undefined) extra.VERCEL_PROJECT_ID = ids.project;
    const childEnv = env(extra);
    if (ids.org === undefined) delete childEnv.VERCEL_ORG_ID;
    if (ids.project === undefined) delete childEnv.VERCEL_PROJECT_ID;
    const result = spawnSync(process.execPath, [script, 'link-plan'], { cwd: root, encoding: 'utf8', env: childEnv });
    const called = existsSync(marker) ? readFileSync(marker, 'utf8') : '';
    if (existsSync(marker)) rmSync(marker);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, text: `${result.stdout}${result.stderr}`, called };
  }

  const skipped = plan({ org: ORG, project: PROJECT });
  assert.equal(skipped.status, 0, skipped.text);
  assert.equal(skipped.stdout, 'vercel: link skipped because org and project were already set\n');
  assert.equal(skipped.stderr, '');
  assert.equal(skipped.called, '');
  assert.equal(skipped.text.includes(ORG), false);
  assert.equal(skipped.text.includes(PROJECT), false);
  assert.equal(skipped.text.includes(token), false);

  for (const ids of [
    {},
    { org: ORG },
    { project: PROJECT },
    { org: '', project: PROJECT },
    { org: '   ', project: PROJECT },
    { org: ORG, project: '' },
  ]) {
    const missing = plan(ids);
    assert.equal(missing.status, 1, missing.text);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /^refusing: VERCEL_ORG_ID or VERCEL_PROJECT_ID is missing; not deploying\n$/);
    assert.equal(missing.called, '');
    assert.equal(missing.text.includes('vercel: deploying'), false);
    assert.equal(missing.text.includes('link skipped'), false);
    assert.equal(missing.text.includes(token), false);
  }

  const wrongOrg = plan({ org: token, project: PROJECT });
  assert.equal(wrongOrg.status, 1, wrongOrg.text);
  assert.match(wrongOrg.stderr, /^refusing: VERCEL_ORG_ID or VERCEL_PROJECT_ID is not the amberleaf collab-hub project; not deploying\n$/);
  assert.equal(wrongOrg.called, '');
  assert.equal(wrongOrg.text.includes(token), false);
  assert.equal(wrongOrg.text.includes(ORG), false);
  assert.equal(wrongOrg.text.includes(PROJECT), false);

  const wrongProject = plan({ org: ORG, project: 'prj_not_collab_hub' });
  assert.equal(wrongProject.status, 1, wrongProject.text);
  assert.match(wrongProject.stderr, /not the amberleaf collab-hub project/);
  assert.equal(wrongProject.called, '');
  assert.equal(wrongProject.text.includes('prj_not_collab_hub'), false);

  const source = readFileSync(script, 'utf8');
  const runBody = source.slice(source.indexOf('async function run()'), source.indexOf('async function command('));
  const planAt = runBody.indexOf('applyLinkPlan()');
  const deployAt = runBody.indexOf('deployArgs(');
  assert.ok(planAt > 0 && deployAt > planAt);
  assert.equal(runBody.includes('runVercel(linkArgs())'), false);
  assert.equal(runBody.includes('vercel link failed'), false);
  rmSync(bin, { recursive: true, force: true });
});

test('the deployment URL parser ignores the stable Playground alias', () => {
  const text = [
    'https://collab-hub-abc123.vercel.app',
    'https://collab-hub-git-playground-amberleaf.vercel.app',
  ].join('\n');
  const parsed = run(['parse-deploy-url'], { input: text });
  assert.equal(parsed.stdout.trim(), 'https://collab-hub-abc123.vercel.app');
  assert.equal(run(['parse-deploy-url'], { input: 'https://collab-hub-git-playground-amberleaf.vercel.app\n' }).stdout.trim(), 'none');

  const json = JSON.stringify({
    status: 'ok',
    deployment: { id: 'dpl_Abcdefghijk', url: 'https://collab-hub-abc123.vercel.app', target: null },
    next: [{ command: 'vercel deploy --prod', when: 'Promote to production' }],
    message: `ready ${SUBJECT}`,
  });
  const fromJson = run(['parse-deploy-url'], { input: `Building…\n${json}\nhttps://collab-hub.vercel.app\n` });
  assert.equal(fromJson.status, 0, fromJson.text);
  assert.equal(fromJson.stdout.trim(), 'https://collab-hub-abc123.vercel.app');
  assert.equal(fromJson.text.includes('--prod'), false);
  assert.equal(fromJson.text.includes(SUBJECT), false);
  const production = run(['parse-deploy-url'], {
    input: JSON.stringify({ deployment: { id: 'dpl_Abcdefghijk', url: 'https://collab-hub.vercel.app', target: 'production' } }),
  });
  assert.equal(production.status, 1, production.text);
  assert.equal(production.stdout.trim(), 'production');
});

test('PARTICIPANTS must be the Playground roster (four seats, then four desks), and the value is not printed', () => {
  const ok = run(['check-participants'], { env: { PARTICIPANTS: ROSTER } });
  assert.equal(ok.status, 0, ok.text);
  assert.match(ok.stdout, /^participants: ok\n$/);
  assert.equal(ok.text.includes(ROSTER), false);

  const referee = run(['check-participants'], { env: { PARTICIPANTS: 'grok:agent,referee:agent,hidden-roster-value' } });
  assert.equal(referee.status, 1, referee.text);
  assert.match(referee.stderr, /contains referee/);
  assert.equal(referee.text.includes('hidden-roster-value'), false);

  const wrong = run(['check-participants'], { env: { PARTICIPANTS: 'grok:agent,claude:agent,david:human,google:agent' } });
  assert.equal(wrong.status, 1, wrong.text);
  assert.equal(wrong.text.includes('google:agent'), false);

  // The old four-seat roster is refused now (#2525), and still not printed.
  const old = run(['check-participants'], { env: { PARTICIPANTS: FOUR_SEATS } });
  assert.equal(old.status, 1, old.text);
  assert.match(old.stderr, /^fail: PARTICIPANTS is missing or not the Playground roster\n$/);
  assert.equal(old.text.includes('google:agent'), false);
  // The same names in another order would change the colours: refused too.
  const shuffled = run(['check-participants'], { env: { PARTICIPANTS: ROSTER.split(',').reverse().join(',') } });
  assert.equal(shuffled.status, 1, shuffled.text);
  assert.equal(shuffled.text.includes('desk'), false);
  // One desk missing: refused.
  assert.equal(run(['check-participants'], { env: { PARTICIPANTS: ROSTER.split(',').slice(0, 7).join(',') } }).status, 1);
});

test('the deploy output is parsed before it is redacted, so a commit subject cannot hide the target', () => {
  // A commit titled «production»: redacting it first would turn "target": "production" into
  // "target": "[commit message]" and the production guard would no longer see it.
  const output = `${JSON.stringify({ status: 'ok', deployment: { id: 'dpl_Abcdefghijk', url: 'https://collab-hub-abc123.vercel.app', target: 'production' } })}\n`;
  const raw = run(['parse-deploy-url'], { input: output });
  assert.equal(raw.stdout.trim(), 'production');
  const redacted = run(['redact'], { input: JSON.stringify({ text: output, subjects: ['production'] }) });
  assert.equal(run(['parse-deploy-url'], { input: redacted.stdout }).stdout.trim() === 'production', false);
  // The run path reads the CLI's own output, not the redacted copy.
  const source = readFileSync(script, 'utf8');
  assert.match(source, /deploymentFromCli\(`\$\{deployed\.out\}\\n\$\{deployed\.err\}`\)/);
  assert.doesNotMatch(source, /deploymentFromCli\(\s*(?:printed|redact\()/);
});

test('secrets and a commit subject are redacted, including a PEM', () => {
  const redacted = run(['redact'], {
    input: JSON.stringify({
      text: `token=${SECRET}\n${PEM}\nsubject ${SUBJECT}\n`,
      secrets: [SECRET, PEM],
      subjects: [SUBJECT],
    }),
  });
  assert.equal(redacted.status, 0, redacted.text);
  assert.equal(redacted.stdout.includes(SECRET), false);
  assert.equal(redacted.stdout.includes('LINE-OF-KEY-MATERIAL'), false);
  assert.equal(redacted.stdout.includes(SUBJECT), false);
  assert.match(redacted.stdout, /\[redacted\]/);
  assert.match(redacted.stdout, /\[commit message\]/);
});

test('masking covers each line of a PEM and does not echo a bare secret line', () => {
  const masked = run(['mask'], { env: { APNS_KEY_P8: PEM, VERCEL_TOKEN: SECRET, PARTICIPANTS: ROSTER } });
  assert.equal(masked.status, 0, masked.text);
  assert.match(masked.stdout, /::add-mask::LINE-OF-KEY-MATERIAL\n/);
  assert.match(masked.stdout, new RegExp(`::add-mask::${SECRET}\n`));
  for (const line of masked.stdout.split('\n').filter(Boolean)) assert.match(line, /^::add-mask::/);
});

test('masking splits a PEM stored with literal \\n escapes, so each key line is masked', () => {
  const escaped = PEM.replace(/\n/g, '\\n');
  const masked = run(['mask'], { env: { APNS_KEY_P8: escaped, PARTICIPANTS: ROSTER } });
  assert.equal(masked.status, 0, masked.text);
  const masks = masked.stdout.split('\n').filter(Boolean);
  for (const line of masks) assert.match(line, /^::add-mask::/);
  assert.equal(masks.includes('::add-mask::LINE-OF-KEY-MATERIAL'), true);
  assert.equal(masks.includes('::add-mask::-----BEGIN PRIVATE KEY-----'), true);
  assert.equal(masks.includes(`::add-mask::${escaped}`), true);
  // Escaped \r\n too, and each mask only once.
  const crlf = run(['mask'], { env: { APNS_KEY_P8: PEM.replace(/\n/g, '\\r\\n'), PARTICIPANTS: ROSTER } });
  const crlfMasks = crlf.stdout.split('\n').filter(Boolean);
  assert.equal(crlfMasks.includes('::add-mask::LINE-OF-KEY-MATERIAL'), true);
  assert.equal(crlfMasks.some((line) => line.endsWith('\\r')), false);
  assert.equal(new Set(masks).size, masks.length);
});

test('the schema brake flags migrations, schema.sql, drizzle, the store schema, and the shared SQL constants', () => {
  const same = verdict([]);
  assert.equal(same.status, 0, same.text);
  assert.equal(JSON.parse(same.stdout).changed, false);

  for (const file of ['migrations/022-new.sql', 'schema.sql', 'drizzle/schema.ts', 'drizzle.config.ts', 'db/extra.sql']) {
    const hit = verdict([file]);
    assert.equal(hit.status, 1, file);
    assert.equal(JSON.parse(hit.stdout).reasons.includes(file), true);
  }
  const fixture = verdict(['tests/schema-before-any-participants.sql', 'lib/store.ts']);
  assert.equal(fixture.status, 0, fixture.text);

  const altered = verdict([], store('CREATE TABLE t (id INT)'), store('CREATE TABLE t (id INT, name TEXT)'));
  assert.equal(altered.status, 1, altered.text);
  assert.ok(JSON.parse(altered.stdout).reasons.includes('lib/store.ts schema statements'));
  assert.equal(altered.stdout.includes('CREATE TABLE'), false);

  const constant = verdict([], store('CREATE TABLE t (id INT)'), store('CREATE TABLE t (id INT)'), shared('/^[a-z]+$/'), shared('/^[a-z0-9]+$/'));
  assert.ok(JSON.parse(constant.stdout).reasons.includes('lib/shared.ts NAME_PATTERN'));

  const comment = verdict([], store('CREATE TABLE t (id INT)'), store('CREATE TABLE t (id INT)'), shared(), `${shared()}// a comment\n`);
  assert.equal(comment.status, 0, comment.text);

  const missing = verdict([], 'no schema here', 'no schema here');
  assert.equal(missing.status, 1, missing.text);
  assert.ok(JSON.parse(missing.stdout).reasons.includes('cannot locate the schema statements in lib/store.ts'));
});

test('this repository can locate its schema, and a SHA has no drift against itself', () => {
  const markers = run(['schema-markers']);
  assert.equal(markers.status, 0, markers.text);
  assert.match(markers.stdout, /schema markers: ok/);
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const drift = run(['schema-drift', sha, sha]);
  assert.equal(drift.status, 0, drift.text);
  assert.match(drift.stdout, /schema: unchanged/);
});

test('only an ancestor of the playground ref is accepted', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'trialog-playground-'));
  const author = {
    GIT_AUTHOR_NAME: 'A',
    GIT_AUTHOR_EMAIL: '12345+agent@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'C',
    GIT_COMMITTER_EMAIL: '12345+agent@users.noreply.github.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (args: string[], extra: Record<string, string> = {}) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...author, ...extra } }).trim();
  git(['init', '-q', '-b', 'playground']);
  writeFileSync(path.join(repo, 'file.txt'), 'one\n');
  git(['add', 'file.txt']);
  git(['commit', '-q', '-m', 'one (#1)']);
  const first = git(['rev-parse', 'HEAD']);
  writeFileSync(path.join(repo, 'file.txt'), 'two\n');
  git(['add', 'file.txt']);
  git(['commit', '-q', '-m', 'two (#2)']);
  const tip = git(['rev-parse', 'HEAD']);
  git(['switch', '-q', '-c', 'side', first]);
  writeFileSync(path.join(repo, 'file.txt'), 'side\n');
  git(['add', 'file.txt']);
  git(['commit', '-q', '-m', 'side (#3)']);
  const side = git(['rev-parse', 'HEAD']);

  const check = (sha: string) => run(['assert-on-playground', sha], { cwd: repo, env: { PLAYGROUND_REF: 'playground', PLAYGROUND_NO_FETCH: '1' } });
  assert.equal(check(tip).status, 0, check(tip).text);
  assert.equal(check(first).status, 0, check(first).text);
  const refused = check(side);
  assert.equal(refused.status, 1, refused.text);
  assert.match(refused.stderr, new RegExp(`${side} is not an ancestor of playground`));
  const named = run(['assert-on-playground', 'playground'], { cwd: repo, env: { PLAYGROUND_REF: 'playground', PLAYGROUND_NO_FETCH: '1' } });
  assert.equal(named.status, 1, named.text);
  assert.match(named.stderr, /not a branch name/);
  rmSync(repo, { recursive: true, force: true });
});

test('ci must have succeeded on the exact SHA, and a later failure wins over an older success', () => {
  const runs = [
    { head_sha: SHA, status: 'completed', conclusion: 'success', created_at: '2026-11-30T00:00:00Z' },
    { head_sha: SHA, status: 'completed', conclusion: 'failure', created_at: '2026-11-30T01:00:00Z' },
    { head_sha: OTHER, status: 'completed', conclusion: 'success', created_at: '2026-11-30T02:00:00Z' },
  ];
  assert.equal(run(['ci-decision'], { input: JSON.stringify({ sha: SHA, runs }) }).stdout.trim(), 'fail failure');
  assert.equal(run(['ci-decision'], { input: JSON.stringify({ sha: SHA, runs: [runs[0]] }) }).stdout.trim(), 'ok');
  assert.equal(run(['ci-decision'], { input: JSON.stringify({ sha: SHA, runs: [] }) }).stdout.trim(), 'missing');
  const pending = run(['ci-decision'], { input: JSON.stringify({ sha: SHA, runs: [...runs, { head_sha: SHA, status: 'in_progress', conclusion: null, created_at: '2026-11-30T03:00:00Z' }] }) });
  assert.equal(pending.stdout.trim(), 'wait');
});

test('the live alias commit comes from the git meta, or the deploy stops', () => {
  const found = run(['alias-commit'], { input: JSON.stringify({ meta: { githubCommitSha: SHA, gitCommitSha: SHA } }) });
  assert.equal(found.stdout.trim(), SHA);
  const onlyGit = run(['alias-commit'], { input: JSON.stringify({ meta: { gitCommitSha: SHA } }) });
  assert.equal(onlyGit.stdout.trim(), SHA);
  const disagree = run(['alias-commit'], { input: JSON.stringify({ meta: { githubCommitSha: SHA, gitCommitSha: OTHER } }) });
  assert.equal(disagree.status, 1, disagree.text);
  assert.equal(disagree.stdout.trim(), 'undetermined');
  const missing = run(['alias-commit'], { input: JSON.stringify({ meta: {} }) });
  assert.equal(missing.stdout.trim(), 'undetermined');
});

test('pre-alias inspects the deployment without a pull body, and prints neither secrets nor the commit subject', () => {
  const ok = preAlias({ sha: SHA, deployment: deployment() });
  assert.equal(ok.status, 0, ok.text);
  assert.match(ok.stdout, /git-meta: ok/);
  assert.match(ok.stdout, /pre-alias: ok/);
  assert.equal(ok.stdout.includes('participants:'), false);
  for (const secret of [ROSTER, SUBJECT, SECRET, 'KEYIDVALUE1', 'LINE-OF-KEY-MATERIAL', 'project-roster-not-the-inject']) {
    assert.equal(ok.text.includes(secret), false, secret);
  }

  // A pull body is not read. Bad values in it do not fail the inspect, and are not printed.
  const ignoredPull = preAlias({
    sha: SHA,
    deployment: deployment(),
    pull: pull({
      env: { PARTICIPANTS: 'referee:agent,hidden-roster-value', VERCEL_GIT_COMMIT_MESSAGE: '   ', REFEREE_TOKEN: 'hidden-referee-token' },
      buildEnv: { VERCEL_GIT_COMMIT_SHA: OTHER, VERCEL_GIT_COMMIT_MESSAGE: '' },
    }),
  });
  assert.equal(ignoredPull.status, 0, ignoredPull.text);
  assert.match(ignoredPull.stdout, /pre-alias: ok/);
  for (const secret of ['hidden-roster-value', 'hidden-referee-token', OTHER, SUBJECT, ROSTER]) {
    assert.equal(ignoredPull.text.includes(secret), false, secret);
  }

  const emptyMessage = preAlias({
    sha: SHA,
    deployment: deployment({
      meta: {
        githubCommitRef: 'playground',
        githubCommitSha: SHA,
        gitCommitSha: SHA,
        githubCommitOrg: 'zu-dritt',
        githubCommitRepo: 'trialog',
        githubCommitMessage: '   ',
      },
    }),
  });
  assert.equal(emptyMessage.status, 1, emptyMessage.text);
  assert.match(emptyMessage.stdout, /githubCommitMessage is empty/);
  assert.equal(emptyMessage.text.includes('pre-alias: ok'), false);

  const missingGitName = preAlias({
    sha: SHA,
    deployment: deployment({ env: ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'PARTICIPANTS', 'VERCEL_GIT_COMMIT_SHA'] }),
  });
  assert.equal(missingGitName.status, 1, missingGitName.text);
  assert.match(missingGitName.stdout, /runtime env is missing VERCEL_GIT_COMMIT_MESSAGE/);

  const halfBuild = preAlias({
    sha: SHA,
    deployment: deployment({ build: { env: ['VERCEL_GIT_COMMIT_SHA'] } }),
  });
  assert.equal(halfBuild.status, 1, halfBuild.text);
  assert.match(halfBuild.stdout, /build env is missing VERCEL_GIT_COMMIT_MESSAGE/);

  const production = preAlias({ sha: SHA, deployment: deployment({ target: 'production' }) });
  assert.equal(production.status, 1, production.text);
  assert.match(production.stdout, /not preview/);

  const referee = preAlias({
    sha: SHA,
    deployment: deployment({ env: ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'PARTICIPANTS', 'REFEREE_TOKEN', 'VERCEL_GIT_COMMIT_SHA', 'VERCEL_GIT_COMMIT_MESSAGE'] }),
  });
  assert.equal(referee.status, 1, referee.text);
  assert.match(referee.stdout, /REFEREE_TOKEN/);
  assert.equal(referee.text.includes(ROSTER), false);
});

test('action env is refused before deploy, and VERCEL_GIT_* are not required in that env', () => {
  const actionEnv = {
    APNS_KEY_ID: 'KEYIDVALUE1',
    APNS_TEAM_ID: 'TEAMIDVALUE',
    APNS_KEY_P8: PEM,
    PARTICIPANTS: ROSTER,
  };
  const beforeDeploy = (body: unknown) => run(['before-deploy-verdict'], { input: JSON.stringify(body) });

  const ok = beforeDeploy({ env: actionEnv, sha: SHA, message: SUBJECT });
  assert.equal(ok.status, 0, ok.text);
  assert.match(ok.stdout, /participants: ok/);
  assert.match(ok.stdout, /git-names: ok/);
  assert.match(ok.stdout, /before-deploy: ok/);
  for (const secret of [ROSTER, SUBJECT, 'KEYIDVALUE1', 'TEAMIDVALUE', 'LINE-OF-KEY-MATERIAL']) {
    assert.equal(ok.text.includes(secret), false, secret);
  }

  // Stale VERCEL_GIT_* in the Action env are not the deployment's git env. Vercel sets those
  // from the deploy, so a wrong or empty value here is not a before-deploy failure.
  const staleGit = beforeDeploy({
    env: { ...actionEnv, VERCEL_GIT_COMMIT_SHA: OTHER, VERCEL_GIT_COMMIT_MESSAGE: '' },
    sha: SHA,
    message: SUBJECT,
  });
  assert.equal(staleGit.status, 0, staleGit.text);
  assert.match(staleGit.stdout, /git-names: ok/);
  assert.equal(staleGit.text.includes(OTHER), false);

  const emptyKey = beforeDeploy({ env: { ...actionEnv, APNS_KEY_P8: '  \n' }, sha: SHA, message: SUBJECT });
  assert.equal(emptyKey.status, 1, emptyKey.text);
  assert.match(emptyKey.stdout, /before-deploy: fail: APNS_KEY_P8 is empty/);
  assert.equal(emptyKey.text.includes('LINE-OF-KEY-MATERIAL'), false);
  assert.equal(emptyKey.text.includes('before-deploy: ok'), false);

  const badRoster = beforeDeploy({ env: { ...actionEnv, PARTICIPANTS: 'referee:agent,hidden-roster-value' }, sha: SHA, message: SUBJECT });
  assert.equal(badRoster.status, 1, badRoster.text);
  assert.match(badRoster.stdout, /participants: fail/);
  assert.match(badRoster.stdout, /before-deploy: fail: PARTICIPANTS contains referee/);
  assert.equal(badRoster.text.includes('hidden-roster-value'), false);

  const referee = beforeDeploy({ env: { ...actionEnv, REFEREE_TOKEN: 'hidden-referee-token' }, sha: SHA, message: SUBJECT });
  assert.equal(referee.status, 1, referee.text);
  assert.match(referee.stdout, /before-deploy: fail: action env includes REFEREE_TOKEN/);
  assert.equal(referee.text.includes('hidden-referee-token'), false);
  assert.equal(referee.text.includes(ROSTER), false);

  const emptyMessage = beforeDeploy({ env: actionEnv, sha: SHA, message: '   ' });
  assert.equal(emptyMessage.status, 1, emptyMessage.text);
  assert.match(emptyMessage.stdout, /before-deploy: fail: the commit subject is empty, so VERCEL_GIT_COMMIT_MESSAGE cannot be set/);
  assert.equal(emptyMessage.text.includes(SUBJECT), false);

  const branch = beforeDeploy({ env: actionEnv, sha: 'playground', message: SUBJECT });
  assert.equal(branch.status, 1, branch.text);
  assert.match(branch.stdout, /exact 40-character SHA/);

  const job = {
    EVENT_NAME: 'workflow_dispatch',
    INPUT_SHA: SHA,
    INPUT_ACTION: 'deploy',
    GITHUB_REF: 'refs/heads/playground',
    GITHUB_REPOSITORY: 'zu-dritt/trialog',
    VERCEL_TOKEN: SECRET,
    ...actionEnv,
  };
  const refused = run(['run'], { env: { ...job, REFEREE_TOKEN: 'hidden-referee-token' } });
  assert.equal(refused.status, 1, refused.text);
  assert.match(refused.stderr, /fail: action env includes REFEREE_TOKEN/);
  assert.equal(refused.text.includes('vercel: deploying'), false);
  assert.equal(refused.text.includes('hidden-referee-token'), false);

  const emptyApns = run(['run'], { env: { ...job, APNS_TEAM_ID: '   ' } });
  assert.equal(emptyApns.status, 1, emptyApns.text);
  assert.match(emptyApns.stderr, /fail: APNS_TEAM_ID is empty/);
  assert.equal(emptyApns.text.includes('vercel: deploying'), false);

  const source = readFileSync(script, 'utf8');
  const runBody = source.slice(source.indexOf('async function run()'), source.indexOf('async function command('));
  assert.ok(runBody.indexOf('requireSecrets()') < runBody.indexOf('deployArgs('));
  assert.ok(runBody.indexOf('gitNamesVerdict(') < runBody.indexOf('deployArgs('));
  assert.ok(runBody.indexOf('waitUntilReady(') < runBody.indexOf('preAliasVerdict('));
  assert.ok(runBody.indexOf('preAliasVerdict(') < runBody.indexOf('aliasArgs('));
  assert.equal(runBody.includes('/v3/env/pull/'), false);
  assert.equal(runBody.includes('env pull returned'), false);
});

test('the deploy step passes the job token so the CI wait can run', () => {
  const yaml = readFileSync(path.join(root, '.github/workflows/playground-deploy.yml'), 'utf8');
  const step = yaml.slice(yaml.indexOf('- name: Deploy or roll back'));
  const envBlock = step.slice(step.indexOf('\n        env:'), step.indexOf('\n        run:'));
  assert.match(envBlock, /GITHUB_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/);
  assert.equal(envBlock.includes('secrets.GITHUB_TOKEN'), false);
});

test('the workflow stays off the pull request triggers and does not deploy production', () => {
  const yaml = readFileSync(path.join(root, '.github/workflows/playground-deploy.yml'), 'utf8');
  assert.equal(yaml.includes('pull_request'), false);
  assert.equal(yaml.includes('--prod'), false);
  assert.equal(yaml.replaceAll('GITHUB_TOKEN', '').includes('HUB_TOKEN'), false);
  assert.equal(yaml.includes('REFEREE_TOKEN'), false);
  assert.match(yaml, /branches: \[playground\]/);
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /environment: playground/);
  assert.match(yaml, /github\.ref == 'refs\/heads\/playground'/);
  assert.match(yaml, /PLAYGROUND_AUTODEPLOY/);
  assert.equal(yaml.includes('PLAYGROUND_AUTODEPLOY=true'), false);
  assert.equal(yaml.includes("PLAYGROUND_AUTODEPLOY: 'true'"), false);
  assert.match(yaml, /fetch-depth: 0/);
  assert.match(yaml, /ref: playground/);
  assert.ok(yaml.indexOf('ref: playground') < yaml.indexOf('node scripts/playground-deploy.js run'));
  assert.match(yaml, new RegExp(`VERCEL_ORG_ID: ${ORG}`));
  assert.match(yaml, new RegExp(`VERCEL_PROJECT_ID: ${PROJECT}`));
  assert.match(yaml, /contents: read/);
  assert.match(yaml, /actions: read/);
  assert.equal(yaml.includes('pull-requests:'), false);
  assert.match(yaml, /vercel@68\.0\.0/);
  assert.match(yaml, /cancel-in-progress: false/);
  const source = readFileSync(script, 'utf8');
  assert.equal(source.includes('scripts/hub.js'), false);
  assert.equal(source.replaceAll('GITHUB_TOKEN', '').includes('HUB_TOKEN'), false);
  assert.equal(source.includes('--prod') && source.includes("args.includes('--prod')"), true);
});

// acknowledge_schema (cards #2386, #2390; Grok, #2476): the one way past the schema brake.
const gate = (input: Record<string, unknown>) => run(['schema-gate'], { input: JSON.stringify(input) });
const DRIFT = { changed: true, reasons: ['migrations/024-x.sql', 'lib/store.ts schema statements'] };

test('a schema change passes the brake only on a hand run that names the full SHA being deployed', () => {
  const ok = gate({ drift: DRIFT, event: 'workflow_dispatch', acknowledge: SHA, sha: SHA });
  assert.equal(ok.status, 0, ok.text);
  assert.equal(ok.stdout.trim(), `schema: acknowledged by dispatch for ${SHA}: migrations/024-x.sql, lib/store.ts schema statements`);
  // Upper case and spaces around it are the same SHA.
  assert.equal(gate({ drift: DRIFT, event: 'workflow_dispatch', acknowledge: `  ${SHA.toUpperCase()} `, sha: SHA }).status, 0);
});

test('anything else keeps the brake on: a short SHA, another SHA, empty, a branch name, «true», a push', () => {
  const refuse = (acknowledge: unknown, event = 'workflow_dispatch', why = String(acknowledge)) => {
    const r = gate({ drift: DRIFT, event, acknowledge, sha: SHA });
    assert.equal(r.status, 1, why);
    assert.match(r.stderr, /schema brake: migrations\/024-x\.sql, lib\/store\.ts schema statements\. Not deploying and not moving the alias\./, why);
    assert.equal(r.stdout.includes('acknowledged'), false, why);
  };
  refuse(SHA.slice(0, 7), 'workflow_dispatch', 'a short SHA');
  refuse(OTHER, 'workflow_dispatch', 'another commit');
  refuse('', 'workflow_dispatch', 'empty');
  refuse(undefined, 'workflow_dispatch', 'not given');
  refuse('playground', 'workflow_dispatch', 'a branch name');
  refuse('true', 'workflow_dispatch', '«true»');
  refuse(`${SHA}0`, 'workflow_dispatch', 'too long');
  refuse(SHA, 'push', 'a push, even if the value were there');
});

test('without a schema change the input is ignored', () => {
  for (const acknowledge of ['', OTHER, 'true', SHA]) {
    const r = gate({ drift: { changed: false, reasons: [] }, event: 'workflow_dispatch', acknowledge, sha: SHA });
    assert.equal(r.status, 0, acknowledge);
    assert.equal(r.stdout.trim(), 'schema: unchanged');
  }
  assert.equal(gate({ drift: { changed: false, reasons: [] }, event: 'push', acknowledge: '', sha: SHA }).status, 0);
});

test('the run uses the gate, and the workflow declares the input and passes it only on a hand run', () => {
  const source = readFileSync(script, 'utf8');
  const runBody = source.slice(source.indexOf('async function run()'), source.indexOf('async function command('));
  assert.match(runBody, /schemaGate\(\{ drift, event: process\.env\.EVENT_NAME, acknowledge: process\.env\.INPUT_ACKNOWLEDGE_SCHEMA, sha \}\)/);
  assert.match(runBody, /if \(!schema\.ok\) brake\(schema\.message\);/);
  assert.ok(runBody.indexOf('schemaGate(') < runBody.indexOf('waitForCi('), 'the brake comes before the CI wait and the deploy');
  const yaml = readFileSync(path.join(root, '.github/workflows/playground-deploy.yml'), 'utf8');
  const inputs = yaml.slice(yaml.indexOf('workflow_dispatch:'), yaml.indexOf('permissions:'));
  assert.match(inputs, /acknowledge_schema:\n\s+description: [^\n]+\n\s+required: false\n\s+type: string\n\s+default: ''/);
  const step = yaml.slice(yaml.indexOf('- name: Deploy or roll back'));
  const envBlock = step.slice(step.indexOf('\n        env:'), step.indexOf('\n        run:'));
  assert.match(envBlock, /INPUT_ACKNOWLEDGE_SCHEMA: \$\{\{ github\.event_name == 'workflow_dispatch' && github\.event\.inputs\.acknowledge_schema \|\| '' \}\}/, 'a push run gets an empty value');
  assert.equal(yaml.match(/acknowledge_schema/g)?.length, 2, 'declared once, read once');
});

// The hub's seat tokens from GitHub (1 Dec): passed by name when set, never a value on argv or in a log.
interface DeployModule {
  SEAT_TOKEN_NAMES: string[];
  MIN_TOKEN_LENGTH: number;
  tokenEnvName: (name: string) => string;
  seatTokensToPass: (env: Record<string, string>) => string[];
  deployArgs: (input: { sha: string; message: string; env?: Record<string, string> }) => string[];
  assertPreviewDeployArgs: (args: string[], secrets?: string[]) => void;
}
/** The script itself (plain JS, no types), loaded by its path: importing it doesn't run it. */
const deployModule = () => import(/* @vite-ignore */ script) as Promise<DeployModule>;
const SEAT_A = 'SEAT-TOKEN-SENTINEL-grok-0123456789';
const SEAT_B = 'SEAT-TOKEN-SENTINEL-gdesk2-012345678';

test('the seat token names are the roster\'s, by the hub\'s own rule', async () => {
  const deploy = await deployModule();
  const participants = await import('../lib/participants');
  assert.deepEqual(deploy.SEAT_TOKEN_NAMES, SEAT_TOKENS);
  assert.deepEqual(deploy.SEAT_TOKEN_NAMES, ROSTER.split(',').map((e) => participants.tokenEnvName(e.split(':')[0])));
  for (const name of ['grok', 'google-desk-2']) assert.equal(deploy.tokenEnvName(name), participants.tokenEnvName(name));
  assert.equal(deploy.MIN_TOKEN_LENGTH, participants.MIN_TOKEN_LENGTH);
});

test('a seat token set in GitHub is passed by name; one not set (or blank) is not passed', async () => {
  const { seatTokensToPass } = await deployModule();
  assert.deepEqual(seatTokensToPass({ GROK_TOKEN: SEAT_A, GOOGLE_DESK_2_TOKEN: SEAT_B, CLAUDE_TOKEN: '', DAVID_TOKEN: '   ' }), ['GROK_TOKEN', 'GOOGLE_DESK_2_TOKEN']);
  assert.deepEqual(seatTokensToPass({}), []);

  const printed = run(['print-deploy-args'], {
    input: JSON.stringify({ sha: SHA, message: SUBJECT }),
    env: { PARTICIPANTS: ROSTER, GROK_TOKEN: SEAT_A, GOOGLE_DESK_2_TOKEN: SEAT_B, CLAUDE_TOKEN: '' },
  });
  assert.equal(printed.status, 0, printed.text);
  const args = JSON.parse(printed.stdout) as string[];
  const envNames = args.filter((_, i) => args[i - 1] === '--env');
  assert.ok(envNames.includes('GROK_TOKEN') && envNames.includes('GOOGLE_DESK_2_TOKEN'), 'passed when set');
  for (const name of SEAT_TOKENS.filter((n) => n !== 'GROK_TOKEN' && n !== 'GOOGLE_DESK_2_TOKEN')) assert.equal(args.includes(name), false, `${name}: not set, not passed`);
  assert.equal(printed.text.includes(SEAT_A) || printed.text.includes(SEAT_B), false, 'never a value on argv or in the output');
  assert.equal(args.some((a) => /_TOKEN=/.test(a)), false);

  const none = JSON.parse(run(['print-deploy-args'], { input: JSON.stringify({ sha: SHA, message: SUBJECT }), env: { PARTICIPANTS: ROSTER } }).stdout) as string[];
  assert.equal(none.some((a) => SEAT_TOKENS.includes(a)), false, 'none set: none passed, Vercel\'s project values apply');
});

test('a seat token value on argv is refused, and it is redacted from what the script prints', async () => {
  const { assertPreviewDeployArgs, deployArgs } = await deployModule();
  const args = deployArgs({ sha: SHA, message: SUBJECT, env: { GROK_TOKEN: SEAT_A } });
  assert.throws(() => assertPreviewDeployArgs([...args, '--env', `GROK_TOKEN=${SEAT_A}`]), /GROK_TOKEN value on argv/);
  // A commit subject that carries a seat token: refused as a secret on argv, and the error doesn't show it.
  const leaked = run(['print-deploy-args'], { input: JSON.stringify({ sha: SHA, message: `note ${SEAT_A}` }), env: { GROK_TOKEN: SEAT_A } });
  assert.equal(leaked.status, 1, leaked.text);
  assert.equal(leaked.text.includes(SEAT_A), false);
});

test('seat tokens are masked in the Action log, like the other secrets', () => {
  const masked = run(['mask'], { env: { VERCEL_TOKEN: SECRET, PARTICIPANTS: ROSTER, GROK_TOKEN: SEAT_A, GOOGLE_DESK_2_TOKEN: SEAT_B } });
  assert.equal(masked.status, 0, masked.text);
  assert.match(masked.stdout, new RegExp(`::add-mask::${SEAT_A}\n`));
  assert.match(masked.stdout, new RegExp(`::add-mask::${SEAT_B}\n`));
});

test('before deploy: the names passed are listed (no values); a seat token too short for the hub is refused', () => {
  const actionEnv = { APNS_KEY_ID: 'KEYIDVALUE1', APNS_TEAM_ID: 'TEAMIDVALUE', APNS_KEY_P8: PEM, PARTICIPANTS: ROSTER };
  const beforeDeploy = (extra: Record<string, string>) => run(['before-deploy-verdict'], { input: JSON.stringify({ env: { ...actionEnv, ...extra }, sha: SHA, message: SUBJECT }) });
  const none = beforeDeploy({});
  assert.equal(none.status, 0, none.text);
  assert.match(none.stdout, /seat tokens: none from GitHub; the rest from the Vercel project/);
  const some = beforeDeploy({ GROK_TOKEN: SEAT_A });
  assert.equal(some.status, 0, some.text);
  assert.match(some.stdout, /seat tokens: GROK_TOKEN from GitHub; the rest from the Vercel project/);
  assert.equal(some.text.includes(SEAT_A), false);
  const short = beforeDeploy({ GROK_TOKEN: 'too-short-1' });
  assert.equal(short.status, 1, short.text);
  assert.match(short.text, /GROK_TOKEN is shorter than 16 characters/);
  assert.equal(short.text.includes('too-short-1'), false);
});

test('pre-alias: a seat token passed must be in the deployment\'s runtime env', () => {
  const missing = preAlias({ deployment: deployment(), sha: SHA, seatTokens: ['GROK_TOKEN'] });
  assert.equal(missing.status, 1, missing.text);
  assert.match(missing.stdout, /runtime env is missing GROK_TOKEN/);
  const there = preAlias({ deployment: deployment({ env: [...(deployment().env as string[]), 'GROK_TOKEN'] }), sha: SHA, seatTokens: ['GROK_TOKEN'] });
  assert.equal(there.status, 0, there.text);
  assert.equal(preAlias({ deployment: deployment(), sha: SHA }).status, 0, 'none passed: nothing more required');
});

test('the workflow hands each seat token secret to the mask and deploy steps, and nowhere else', () => {
  const workflow = readFileSync(path.resolve(root, '.github/workflows/playground-deploy.yml'), 'utf8');
  for (const name of SEAT_TOKENS) {
    const lines = workflow.split('\n').filter((l) => l.includes(`secrets.${name} `) || l.includes(`secrets.${name}}`));
    assert.equal(lines.length, 2, `${name}: in the mask and the deploy step`);
    for (const l of lines) assert.equal(l.trim(), `${name}: \${{ secrets.${name} }}`);
  }
});
// merge_pr's GitHub token (roadmap card rm_f899adb0e13a7798): optional, passed by name only when set.
const MERGE = 'MERGE-TOKEN-SENTINEL-github-0123456789';

test('the merge token is passed by name when set, not when blank, and never on argv', async () => {
  const deploy = (await deployModule()) as DeployModule & { MERGE_TOKEN_NAME: string; mergeTokenToPass: (env: Record<string, string>) => string[] };
  assert.equal(deploy.MERGE_TOKEN_NAME, 'TRIALOG_GITHUB_MERGE_TOKEN');
  assert.deepEqual(deploy.mergeTokenToPass({ TRIALOG_GITHUB_MERGE_TOKEN: MERGE }), ['TRIALOG_GITHUB_MERGE_TOKEN']);
  assert.deepEqual(deploy.mergeTokenToPass({ TRIALOG_GITHUB_MERGE_TOKEN: '  ' }), []);
  assert.deepEqual(deploy.mergeTokenToPass({}), []);

  const printed = run(['print-deploy-args'], { input: JSON.stringify({ sha: SHA, message: SUBJECT }), env: { PARTICIPANTS: ROSTER, TRIALOG_GITHUB_MERGE_TOKEN: MERGE } });
  assert.equal(printed.status, 0, printed.text);
  const args = JSON.parse(printed.stdout) as string[];
  assert.ok(args.some((a, i) => a === 'TRIALOG_GITHUB_MERGE_TOKEN' && args[i - 1] === '--env'), 'passed by name');
  assert.equal(printed.text.includes(MERGE), false, 'never the value');
  assert.equal(args.some((a) => a.startsWith('TRIALOG_GITHUB_MERGE_TOKEN=')), false);
  assert.ok(args.includes('TRIALOG_REPO=zu-dritt/trialog'), 'the repository is already set by the script');
  assert.equal(args.some((a) => a.includes('MERGE_PR_AGENTS')), false, 'MERGE_PR_AGENTS stays unset: google by default');

  for (const blank of [{}, { TRIALOG_GITHUB_MERGE_TOKEN: '' }] as Record<string, string>[]) {
    const none = JSON.parse(run(['print-deploy-args'], { input: JSON.stringify({ sha: SHA, message: SUBJECT }), env: { PARTICIPANTS: ROSTER, ...blank } }).stdout) as string[];
    assert.equal(none.includes('TRIALOG_GITHUB_MERGE_TOKEN'), false, 'absent when blank');
  }
  assert.throws(() => deploy.assertPreviewDeployArgs([...deploy.deployArgs({ sha: SHA, message: SUBJECT }), '--env', `TRIALOG_GITHUB_MERGE_TOKEN=${MERGE}`]), /TRIALOG_GITHUB_MERGE_TOKEN value on argv/);
});

test('the merge token is masked, redacted, logged by name only, and checked before the alias', () => {
  const masked = run(['mask'], { env: { VERCEL_TOKEN: SECRET, PARTICIPANTS: ROSTER, TRIALOG_GITHUB_MERGE_TOKEN: MERGE } });
  assert.equal(masked.status, 0, masked.text);
  assert.match(masked.stdout, new RegExp(`::add-mask::${MERGE}\n`));
  const leaked = run(['print-deploy-args'], { input: JSON.stringify({ sha: SHA, message: `note ${MERGE}` }), env: { TRIALOG_GITHUB_MERGE_TOKEN: MERGE } });
  assert.equal(leaked.status, 1, leaked.text);
  assert.equal(leaked.text.includes(MERGE), false, 'redacted from what the script prints');

  const actionEnv = { APNS_KEY_ID: 'KEYIDVALUE1', APNS_TEAM_ID: 'TEAMIDVALUE', APNS_KEY_P8: PEM, PARTICIPANTS: ROSTER };
  const beforeDeploy = (extra: Record<string, string>) => run(['before-deploy-verdict'], { input: JSON.stringify({ env: { ...actionEnv, ...extra }, sha: SHA, message: SUBJECT }) });
  const set = beforeDeploy({ TRIALOG_GITHUB_MERGE_TOKEN: MERGE });
  assert.equal(set.status, 0, set.text);
  assert.match(set.stdout, /^merge token: from GitHub$/m);
  assert.equal(set.text.includes(MERGE), false);
  assert.match(beforeDeploy({}).stdout, /^merge token: none$/m);
  assert.match(beforeDeploy({ TRIALOG_GITHUB_MERGE_TOKEN: ' ' }).stdout, /^merge token: none$/m);

  const missing = preAlias({ deployment: deployment(), sha: SHA, seatTokens: ['TRIALOG_GITHUB_MERGE_TOKEN'] });
  assert.equal(missing.status, 1, missing.text);
  assert.match(missing.stdout, /runtime env is missing TRIALOG_GITHUB_MERGE_TOKEN/);
  const there = preAlias({ deployment: deployment({ env: [...(deployment().env as string[]), 'TRIALOG_GITHUB_MERGE_TOKEN'] }), sha: SHA, seatTokens: ['TRIALOG_GITHUB_MERGE_TOKEN'] });
  assert.equal(there.status, 0, there.text);
});

test('the workflow hands the merge token to the mask and deploy steps, and nowhere else', () => {
  const workflow = readFileSync(path.resolve(root, '.github/workflows/playground-deploy.yml'), 'utf8');
  const lines = workflow.split('\n').filter((l) => l.includes('secrets.TRIALOG_GITHUB_MERGE_TOKEN'));
  assert.equal(lines.length, 2);
  for (const l of lines) assert.equal(l.trim(), 'TRIALOG_GITHUB_MERGE_TOKEN: ${{ secrets.TRIALOG_GITHUB_MERGE_TOKEN }}');
});

// Tokens unique before the alias (1 Dec): the new deployment's hub is asked without a token.
test('hub-config: the hub\'s configuration error refuses the alias; its 401 passes; anything else is logged as not checked', async () => {
  const { HUB_MISCONFIGURED, hubConfigVerdict } = (await import(/* @vite-ignore */ script)) as { HUB_MISCONFIGURED: string; hubConfigVerdict: (r: { status: number | null; body: unknown }) => { ok: boolean; line: string } };
  const { MISCONFIGURED } = await import('../lib/http');
  assert.equal(HUB_MISCONFIGURED, MISCONFIGURED, 'the same words the hub answers with');

  const clash = hubConfigVerdict({ status: 500, body: { error: MISCONFIGURED } });
  assert.equal(clash.ok, false);
  assert.match(clash.line, /^hub-config: fail: the new deployment reports a configuration error \(two seats with the same token/);
  assert.deepEqual(hubConfigVerdict({ status: 401, body: { error: 'Missing or wrong token. Send "Authorization: Bearer <your token>".' } }), { ok: true, line: 'hub-config: ok' });
  for (const [status, body, line] of [
    [500, { error: 'Server error. Check the Vercel function logs.' }, 'hub-config: not checked (the deployment answered 500)'],
    [401, null, 'hub-config: not checked (the deployment answered 401, not the hub)'],
    [302, null, 'hub-config: not checked (the deployment answered 302, not the hub)'],
    [null, null, 'hub-config: not checked (the deployment answered nothing, not the hub)'],
  ] as const) {
    assert.deepEqual(hubConfigVerdict({ status, body }), { ok: true, line }, String(status));
  }

  const cli = run(['hub-config-verdict'], { input: JSON.stringify({ status: 500, body: { error: MISCONFIGURED } }) });
  assert.equal(cli.status, 1, cli.text);
  assert.match(cli.stdout, /hub-config: fail/);
});

test('hub-config: a real hub with two seats sharing a token answers the configuration error to a request without a token', async () => {
  const keep = { ...process.env };
  try {
    for (const name of ['GROK_TOKEN', 'CLAUDE_TOKEN', 'DAVID_TOKEN']) delete process.env[name];
    process.env.PARTICIPANTS = 'grok:agent,claude:agent,david:human:Orchestrator';
    process.env.GROK_TOKEN = 'shared-token-0123456789abcdef';
    process.env.CLAUDE_TOKEN = 'shared-token-0123456789abcdef';
    process.env.DAVID_TOKEN = 'david-token-0123456789abcdefgh';
    const route = (await import('../app/api/participants/route')) as unknown as { GET: (r: Request) => Promise<Response> };
    // The hub logs the configuration error; quiet here, and put back even when the request throws.
    const error = console.error;
    console.error = () => {};
    let res: Response;
    try {
      res = await route.GET(new Request('https://collab-hub-abc.vercel.app/api/participants'));
    } finally {
      console.error = error;
    }
    const { hubConfigVerdict } = (await import(/* @vite-ignore */ script)) as { hubConfigVerdict: (r: { status: number | null; body: unknown }) => { ok: boolean; line: string } };
    const verdict = hubConfigVerdict({ status: res.status, body: await res.json() });
    assert.equal(verdict.ok, false, verdict.line);
    process.env.CLAUDE_TOKEN = 'claude-token-0123456789abcdefg';
    const fine = await route.GET(new Request('https://collab-hub-abc.vercel.app/api/participants'));
    assert.deepEqual(hubConfigVerdict({ status: fine.status, body: await fine.json() }), { ok: true, line: 'hub-config: ok' });
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});

test('run asks the new deployment after the pre-alias checks and before the alias moves', () => {
  const source = readFileSync(script, 'utf8');
  const runBody = source.slice(source.indexOf('async function run()'));
  const pre = runBody.indexOf("refuse('pre-alias checks failed");
  const probe = runBody.indexOf('await probeHubConfig(deploymentUrl)');
  const alias = runBody.indexOf('runVercel(aliasArgs(deploymentUrl))');
  assert.ok(pre > 0 && probe > pre && alias > probe, 'pre-alias, then the hub, then the alias');
  assert.match(runBody, /if \(!hubConfig\.ok\) refuse\(/);
  assert.match(source, /fetch\(new URL\('\/api\/participants', deploymentUrl\), \{ cache: 'no-store', redirect: 'manual', signal: AbortSignal\.timeout\(HUB_PROBE_MS\) \}\)/, 'no token, no redirect followed, a timeout');
});

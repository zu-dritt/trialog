#!/usr/bin/env node
// Deploy the Trialog Playground alias, or refuse.
//
//   node scripts/playground-deploy.js mask   # ::add-mask:: for the environment secrets (and seat tokens)
//   node scripts/playground-deploy.js gate   # push deploys only when PLAYGROUND_AUTODEPLOY=true
//   node scripts/playground-deploy.js run    # the deploy. The Actions job is the only caller.
//
// Push does not deploy until a human sets PLAYGROUND_AUTODEPLOY=true on the playground
// GitHub environment. This script does not create or set that variable, and it does not post
// to the hub (there is no hub token here). It does not run migrations.
//
// The deploy target is always an exact SHA on origin/playground. The checkout keeps .git so
// `git log -1` can read the subject. That subject is passed as --meta githubCommitMessage,
// which is what Vercel copies into VERCEL_GIT_COMMIT_MESSAGE. next.config.ts reads that (or
// git log -1) and pullRequestOf turns a squash title's «(#n)» into TRIALOG_PR_NUMBER.
//
// The build number is the count of commits up to the SHA (buildNumberOf), passed as the build env
// TRIALOG_BUILD_NUMBER. It only goes up: playground is never force-pushed and every merge adds a
// commit. The «(#n)» went backwards whenever an older pull request merged (1 Dec: «build 190 (was
// 279)»), so it is shown beside the build as «PR n», no longer as the build.
// The subject is not a secret; the environment secrets are, and this script never prints them.
//
// The hub's seat tokens (GROK_TOKEN … GOOGLE_DESK_2_TOKEN, SEAT_TOKEN_NAMES) usually come from the
// Vercel project. One set as a secret of the GitHub «playground» environment is passed to the
// deployment like PARTICIPANTS (runtime `--env NAME`), masked and redacted like the other secrets;
// one not set is not passed, so the project value applies. Vercel's docs and `vercel deploy --help`
// (CLI 68) don't say whether a deployment's `--env` wins over a project variable of the same name.
//
// TRIALOG_GITHUB_MERGE_TOKEN (merge_pr, lib/pr-merge.ts: an approver merges what it approved) is
// passed the same way when the «playground» environment has it, and only then; its value is never
// printed, only «merge token: from GitHub» or «merge token: none» (roadmap card rm_f899adb0e13a7798).
//
// Vercel CLI 68: `--env NAME` with no equals sign reads the value from the process environment,
// so the PEM and the token are not command-line arguments. `--environment preview` only.
//
// Before `vercel deploy`, the Action's env values are checked: APNS_* non-empty, the
// PARTICIPANTS roster, and no REFEREE_TOKEN. Vercel sets VERCEL_GIT_COMMIT_SHA and
// VERCEL_GIT_COMMIT_MESSAGE from the deploy, so those names are not read from the Action
// environment. The SHA and the commit subject passed as meta are checked instead.
// After the deployment is Ready, the deployment object is inspected (state, target,
// project, team, git meta, runtime env names). The env-pull API is not called. Then the new
// deployment's hub is asked, without a token, whether its participants and tokens are usable
// (hubConfigVerdict); two seats sharing a token refuse the alias.
//
// `vercel link` is skipped when VERCEL_ORG_ID and VERCEL_PROJECT_ID are already the
// amberleaf collab-hub ids. The link command asks the CLI to load the user before it
// does anything else. If either id is missing, or either id is not that project, the
// script refuses and does not deploy. Skipping link does not show that `vercel deploy` works.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The Playground's roster, exactly (#2379, #2458, #2525): the four seats, then the four desks. The order
// is the colour order, so it must not be reshuffled.
export const EXPECTED_PARTICIPANTS = 'grok:agent,claude:agent,david:human:Orchestrator,google:agent,grok-desk-1:agent,grok-desk-2:agent,google-desk-1:agent,google-desk-2:agent';
export const ALIAS = 'collab-hub-git-playground-amberleaf.vercel.app';
export const ORG_ID = 'team_F63KdIdIzcZd7AGn8hTQtxJi';
export const PROJECT_ID = 'prj_OaADmuvCS4WS2bwxWbPipBtVHGRJ';
export const SCOPE = 'amberleaf';
export const PROJECT_NAME = 'collab-hub';
export const REPOSITORY = 'zu-dritt/trialog';

// The same rule as tokenEnvName in lib/participants.ts (a test keeps the two equal): this script runs
// as plain Node and doesn't load the app's TypeScript.
export const tokenEnvName = (name) => `${name.toUpperCase().replace(/-/g, '_')}_TOKEN`;
/**
 * The hub's seat tokens, one per participant of the roster (GROK_TOKEN … GOOGLE_DESK_2_TOKEN). Each one
 * set as a secret in the GitHub «playground» environment is passed to the deployment as runtime env, as
 * PARTICIPANTS is; one not set there is not passed, and Vercel's project value applies (hub, 1 Dec).
 */
export const SEAT_TOKEN_NAMES = EXPECTED_PARTICIPANTS.split(',').map((entry) => tokenEnvName(entry.split(':')[0]));

/** The GitHub token merge_pr uses on the hub (lib/pr-merge.ts). Optional: passed only when set. */
export const MERGE_TOKEN_NAME = 'TRIALOG_GITHUB_MERGE_TOKEN';

const SECRET_NAMES = ['VERCEL_TOKEN', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'PARTICIPANTS', ...SEAT_TOKEN_NAMES, MERGE_TOKEN_NAME];
const RUNTIME_NAMES = ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'PARTICIPANTS'];

/** The shortest token the hub accepts (MIN_TOKEN_LENGTH in lib/participants.ts; a test keeps the two equal). */
export const MIN_TOKEN_LENGTH = 16;

/** The seat tokens set (non-empty) in `env`, in roster order: the ones this deploy passes. Names only. */
export function seatTokensToPass(env = process.env) {
  return SEAT_TOKEN_NAMES.filter((name) => typeof env[name] === 'string' && env[name].trim() !== '');
}

/** [MERGE_TOKEN_NAME] when `env` has it (non-empty), else []. Names only. */
export function mergeTokenToPass(env = process.env) {
  const value = env[MERGE_TOKEN_NAME];
  return typeof value === 'string' && value.trim() !== '' ? [MERGE_TOKEN_NAME] : [];
}

/** Every optional secret this deploy passes by name: the seat tokens set, then the merge token if set. */
export function optionalSecretsToPass(env = process.env) {
  return [...seatTokensToPass(env), ...mergeTokenToPass(env)];
}
const GIT_NAMES = ['VERCEL_GIT_COMMIT_SHA', 'VERCEL_GIT_COMMIT_MESSAGE'];
const PUBLIC_ENV = {
  HUB_NAME: 'Trialog Playground',
  TRIALOG_REPO: 'zu-dritt/trialog',
  TRIALOG_DEMO_URL: 'https://trialog-demo.vercel.app',
  // The seat supervisor's page on the Mac that runs the seats; the link only opens there.
  TRIALOG_SUPERVISOR_URL: 'http://127.0.0.1:4550/',
};
const SCHEMA_CONSTANTS = ['NAME_PATTERN', 'MAIN_ROOM', 'MAX_ATTACHMENT_BYTES'];
const SKIP_LINE = 'skip: PLAYGROUND_AUTODEPLOY is not true, so this push does not deploy Playground';
const BRAKE = 'Not deploying and not moving the alias. The orchestrator must agree on the hub first.';
const READY_STATES = new Set(['BLOCKED', 'BUILDING', 'CANCELED', 'ERROR', 'INITIALIZING', 'QUEUED', 'READY']);
const CI_WAIT_MS = 20 * 60 * 1000;
const CI_POLL_MS = 15 * 1000;
const READY_WAIT_MS = 15 * 60 * 1000;
/** The hub's own answer when its participants setting can't be used (MISCONFIGURED in lib/http.ts; a test keeps the two equal). */
export const HUB_MISCONFIGURED = 'Configuration error. The details are in the server log.';
/** How long the new deployment may take to answer the config probe (a cold start included). */
const HUB_PROBE_MS = 30 * 1000;
const READY_POLL_MS = 10 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function secretValues() {
  return SECRET_NAMES.map((name) => process.env[name]).filter((value) => typeof value === 'string' && value.length >= 8);
}

export function redact(text, { secrets = [], subjects = [] } = {}) {
  let out = String(text);
  const items = [
    ...secrets.filter((value) => typeof value === 'string' && value.length >= 8).map((value) => [value, '[redacted]']),
    ...subjects.filter((value) => typeof value === 'string' && value.length >= 4).map((value) => [value, '[commit message]']),
  ].sort((a, b) => b[0].length - a[0].length);
  for (const [value, replacement] of items) {
    out = out.split(value).join(replacement);
    const oneLine = value.replace(/\r?\n/g, '\\n');
    if (oneLine !== value) out = out.split(oneLine).join(replacement);
  }
  return out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted]');
}

// GitHub masks one line at a time, so a multi-line secret (a PEM) is masked line by line, and
// also whole in its one-line form. A PEM pasted into a secret with literal «\n» escapes is one
// line to GitHub but still holds every key line, so those escapes split it too.
function emitMask(value) {
  const normalized = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const masks = new Set([normalized.replace(/\n/g, '\\n')]);
  for (const line of normalized.split(/\n|\\r\\n|\\n|\\r/)) if (line) masks.add(line);
  for (const mask of masks) process.stdout.write(`::add-mask::${mask}\n`);
}

function maskSecrets() {
  for (const name of SECRET_NAMES) {
    const value = process.env[name];
    if (typeof value === 'string' && value.length > 0) emitMask(value);
  }
}

export function shouldDeploy({ event, autodeploy }) {
  if (event === 'push') {
    if (autodeploy === 'true') return { deploy: true };
    return { deploy: false, line: SKIP_LINE };
  }
  if (event === 'workflow_dispatch') return { deploy: true };
  return { deploy: false, line: 'skip: this event does not deploy Playground' };
}

function writeOutput(key, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

export function participantsVerdict(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, reason: 'PARTICIPANTS is missing or not the Playground roster' };
  }
  if (value.toLowerCase().includes('referee')) return { ok: false, reason: 'PARTICIPANTS contains referee' };
  const actual = createHash('sha256').update(value, 'utf8').digest();
  const expected = createHash('sha256').update(EXPECTED_PARTICIPANTS, 'utf8').digest();
  if (!timingSafeEqual(actual, expected)) return { ok: false, reason: 'PARTICIPANTS is missing or not the Playground roster' };
  return { ok: true, reason: 'the Playground roster' };
}

export function normalizeSha(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function shaError(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) return 'refusing: the deploy target must be an exact 40-character SHA, not a branch name';
  return null;
}

function git(args) {
  return spawnSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

export function isSchemaPath(file) {
  const name = String(file).replace(/\\/g, '/');
  if (name.startsWith('tests/')) return false;
  if (name === 'schema.sql' || name.startsWith('migrations/')) return true;
  if (name === 'drizzle.config.ts' || name === 'drizzle.config.js' || name === 'drizzle.config.mjs') return true;
  if (name.startsWith('drizzle/') || name.includes('/drizzle/')) return true;
  if (/(^|\/)schema\.[cm]?[jt]s$/.test(name)) return true;
  if (name.endsWith('.sql')) return true;
  return false;
}

export function schemaRegion(source) {
  if (typeof source !== 'string') return null;
  const start = source.indexOf('const SCHEMA = [');
  const marker = source.indexOf('export const SCHEMA_SQL');
  if (start < 0 || marker < 0 || marker < start) return null;
  const end = source.indexOf('\n', marker);
  return source.slice(start, end === -1 ? source.length : end);
}

export function schemaConstants(source) {
  if (typeof source !== 'string') return null;
  const found = {};
  for (const name of SCHEMA_CONSTANTS) {
    const match = new RegExp(`^export const ${name} = ([^;]+);`, 'm').exec(source);
    if (!match) return null;
    found[name] = match[1].trim();
  }
  return found;
}

export function schemaDrift({ files, storeBefore, storeAfter, sharedBefore, sharedAfter }) {
  if (!Array.isArray(files) || storeBefore == null || storeAfter == null || sharedBefore == null || sharedAfter == null) {
    return { changed: true, reasons: ['the schema cannot be compared'] };
  }
  const reasons = [];
  for (const file of files) {
    if (isSchemaPath(file)) reasons.push(file);
  }
  const beforeRegion = schemaRegion(storeBefore);
  const afterRegion = schemaRegion(storeAfter);
  if (beforeRegion == null || afterRegion == null) reasons.push('cannot locate the schema statements in lib/store.ts');
  else if (beforeRegion !== afterRegion) reasons.push('lib/store.ts schema statements');
  const beforeConstants = schemaConstants(sharedBefore);
  const afterConstants = schemaConstants(sharedAfter);
  if (beforeConstants == null || afterConstants == null) reasons.push('cannot locate NAME_PATTERN, MAIN_ROOM, or MAX_ATTACHMENT_BYTES in lib/shared.ts');
  else {
    for (const name of SCHEMA_CONSTANTS) {
      if (beforeConstants[name] !== afterConstants[name]) reasons.push(`lib/shared.ts ${name}`);
    }
  }
  return { changed: reasons.length > 0, reasons: [...new Set(reasons)] };
}

function gitShow(sha, file) {
  const result = git(['show', `${sha}:${file}`]);
  return result.status === 0 ? result.stdout : null;
}

function changedFiles(from, to) {
  const result = git(['diff', '--name-status', '-M', from, to]);
  if (result.status !== 0) return null;
  const files = [];
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue;
    files.push(...line.split('\t').slice(1).filter(Boolean));
  }
  return files;
}

function driftBetween(live, target) {
  return schemaDrift({
    files: changedFiles(live, target),
    storeBefore: gitShow(live, 'lib/store.ts'),
    storeAfter: gitShow(target, 'lib/store.ts'),
    sharedBefore: gitShow(live, 'lib/shared.ts'),
    sharedAfter: gitShow(target, 'lib/shared.ts'),
  });
}

/**
 * The Playground's build number: how many commits lead up to `sha` (`git rev-list --count`), «285».
 * Each merge into playground adds at least one commit and playground is never force-pushed, so a
 * newer playground commit always has a larger number; a rollback names an older commit and gets its
 * older, smaller number, which is what it is. Empty when git can't count or the checkout is shallow
 * (a shallow history would count too few, and the build would seem to go back); run() refuses then.
 */
export function buildNumberOf(sha, run = git) {
  const shallow = run(['rev-parse', '--is-shallow-repository']);
  if (shallow.status !== 0 || String(shallow.stdout).trim() !== 'false') return '';
  const counted = run(['rev-list', '--count', sha]);
  const n = counted.status === 0 ? String(counted.stdout).trim() : '';
  return /^[1-9]\d{0,6}$/.test(n) ? n : '';
}

export function deployArgs({ sha, message, build = '', env = process.env }) {
  const args = [
    'deploy', '--yes', '--scope', SCOPE, '--environment', 'preview',
    '--meta', 'githubCommitRef=playground',
    '--meta', `githubCommitSha=${sha}`,
    '--meta', `gitCommitSha=${sha}`,
    '--meta', `githubCommitMessage=${message}`,
    '--meta', 'githubCommitOrg=zu-dritt',
    '--meta', 'githubCommitRepo=trialog',
  ];
  for (const [key, value] of Object.entries(PUBLIC_ENV)) {
    args.push('--build-env', `${key}=${value}`, '--env', `${key}=${value}`);
  }
  // Written into the code at build time (next.config.ts), so a build env is enough.
  if (/^[1-9]\d{0,6}$/.test(String(build))) args.push('--build-env', `TRIALOG_BUILD_NUMBER=${build}`);
  for (const name of RUNTIME_NAMES) args.push('--env', name);
  // A seat token is passed only when GitHub has it, by name: `--env NAME` reads the value from this
  // process, so it is never an argument.
  for (const name of optionalSecretsToPass(env)) args.push('--env', name);
  return args;
}

export function assertPreviewDeployArgs(args, secrets = []) {
  const problems = [];
  if (args.includes('--prod') || args.includes('--production')) problems.push('production flag');
  const environmentAt = args.indexOf('--environment');
  if (args[environmentAt + 1] !== 'preview') problems.push('environment');
  if (args.includes('--token')) problems.push('token flag');
  if (args.some((arg) => arg.includes('REFEREE'))) problems.push('referee');
  for (const name of [...RUNTIME_NAMES, ...SEAT_TOKEN_NAMES, MERGE_TOKEN_NAME, 'VERCEL_TOKEN']) {
    if (args.some((arg) => arg.startsWith(`${name}=`))) problems.push(`${name} value on argv`);
  }
  for (const key of ['githubCommitRef=playground', 'githubCommitOrg=zu-dritt', 'githubCommitRepo=trialog']) {
    if (!args.includes(key)) problems.push(key);
  }
  const shaArg = args.find((arg) => arg.startsWith('githubCommitSha='));
  const gitShaArg = args.find((arg) => arg.startsWith('gitCommitSha='));
  if (!shaArg || !gitShaArg || shaArg.slice('githubCommitSha='.length) !== gitShaArg.slice('gitCommitSha='.length)) problems.push('commit sha meta');
  const messageArg = args.find((arg) => arg.startsWith('githubCommitMessage='));
  if (!messageArg || messageArg.length <= 'githubCommitMessage='.length) problems.push('commit message');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8 && args.some((arg) => arg.includes(secret))) problems.push('secret on argv');
  }
  if (problems.length > 0) throw new Error(`refusing: deploy arguments are not a preview deploy (${[...new Set(problems)].join(', ')})`);
}

export function linkArgs() {
  return ['link', '--yes', '--scope', SCOPE, '--project', PROJECT_NAME];
}

const LINK_SKIPPED = 'vercel: link skipped because org and project were already set';

function idPresent(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// Skip `vercel link` only when the job already named the amberleaf collab-hub project.
// Anything else refuses. The values are not printed: a wrong id might be a secret.
export function linkPlan(orgId, projectId) {
  if (!idPresent(orgId) || !idPresent(projectId)) {
    return { action: 'refuse', message: 'refusing: VERCEL_ORG_ID or VERCEL_PROJECT_ID is missing; not deploying' };
  }
  if (orgId !== ORG_ID || projectId !== PROJECT_ID) {
    return { action: 'refuse', message: 'refusing: VERCEL_ORG_ID or VERCEL_PROJECT_ID is not the amberleaf collab-hub project; not deploying' };
  }
  return { action: 'skip', line: LINK_SKIPPED };
}

function applyLinkPlan() {
  const plan = linkPlan(process.env.VERCEL_ORG_ID, process.env.VERCEL_PROJECT_ID);
  if (plan.action === 'refuse') refuse(plan.message);
  else console.log(plan.line);
}

export function aliasArgs(deploymentUrl) {
  const host = String(deploymentUrl).trim().replace(/^https:\/\//, '').replace(/\/.*$/, '');
  if (host === ALIAS) throw new Error('refusing: deployment URL is the Playground alias itself');
  if (!/^[a-z0-9.-]+\.vercel\.app$/.test(host)) throw new Error('refusing: deployment URL is not a vercel.app host');
  return ['alias', 'set', `https://${host}`, ALIAS, '--scope', SCOPE];
}

export function deploymentUrlFromCli(text) {
  const matches = String(text).match(/https:\/\/[a-z0-9.-]+\.vercel\.app/g) || [];
  const hosts = matches.filter((url) => !url.includes(ALIAS));
  return hosts.length > 0 ? hosts[hosts.length - 1] : null;
}

function jsonObjects(text) {
  const objects = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j += 1) {
      const char = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          objects.push(text.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return objects;
}

function httpsUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return '';
  const url = value.trim().startsWith('https://') ? value.trim() : `https://${value.trim()}`;
  if (!/^https:\/\/[a-z0-9.-]+\.vercel\.app$/.test(url) || url.includes(ALIAS)) return '';
  return url;
}

// CI runs the CLI without a terminal, so a successful deploy is a JSON document.
// Its "next" hints mention a production deploy; those hints are not a command we run.
// The deployment we just created is deployment.url / deployment.id, not whichever
// vercel.app address happens to be printed last.
export function deploymentFromCli(text) {
  const objects = jsonObjects(String(text));
  for (let i = objects.length - 1; i >= 0; i -= 1) {
    let parsed;
    try {
      parsed = JSON.parse(objects[i]);
    } catch {
      continue;
    }
    const deployment = parsed && parsed.deployment && typeof parsed.deployment === 'object' ? parsed.deployment : parsed;
    if (!deployment || typeof deployment !== 'object' || (!deployment.url && !deployment.id)) continue;
    if (deployment.target === 'production') return { url: '', id: '', production: true };
    const id = typeof deployment.id === 'string' && /^dpl_[A-Za-z0-9]+$/.test(deployment.id) ? deployment.id : '';
    const url = httpsUrl(deployment.url);
    if (url || id) return { url, id, production: false };
  }
  return { url: deploymentUrlFromCli(text) || '', id: '', production: false };
}

export function aliasCommit(deployment) {
  const meta = deployment && deployment.meta;
  if (!meta || typeof meta !== 'object') return null;
  const isSha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
  const github = meta.githubCommitSha;
  const git = meta.gitCommitSha;
  if (isSha(github) && isSha(git) && github !== git) return null;
  if (isSha(github)) return github;
  if (isSha(git)) return git;
  return null;
}

export function ciDecision(runs, sha) {
  const mine = (Array.isArray(runs) ? runs : []).filter((run) => run && run.head_sha === sha);
  if (mine.some((run) => run.status !== 'completed')) return { state: 'wait' };
  if (mine.length === 0) return { state: 'missing' };
  const latest = [...mine].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  if (latest.conclusion === 'success') return { state: 'ok' };
  return { state: 'fail', conclusion: typeof latest.conclusion === 'string' && /^[a-z_]+$/.test(latest.conclusion) ? latest.conclusion : 'not-success' };
}

function envNames(value) {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return new Set(value);
  if (value && typeof value === 'object') return new Set(Object.keys(value));
  return null;
}

function safeState(value) {
  return typeof value === 'string' && READY_STATES.has(value) ? value : 'unknown';
}

// Values the Action passes. VERCEL_GIT_* are not among them: Vercel sets those from the deploy.
export function actionEnvVerdict(env) {
  const source = env && typeof env === 'object' ? env : {};
  const lines = [];
  const fail = (reason) => ({ ok: false, reason, lines });
  for (const name of ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8']) {
    const value = source[name];
    if (typeof value !== 'string' || value.trim() === '') return fail(`${name} is empty`);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'REFEREE_TOKEN')) return fail('action env includes REFEREE_TOKEN');
  const roster = participantsVerdict(source.PARTICIPANTS);
  lines.push(`participants: ${roster.ok ? 'ok' : 'fail'}`);
  if (!roster.ok) return fail(roster.reason);
  // Seat tokens from GitHub: the names passed (never a value); one too short for the hub is refused
  // here, before a deploy that would answer 500 for every request.
  const passed = seatTokensToPass(source);
  lines.push(`seat tokens: ${passed.length ? `${passed.join(', ')} from GitHub` : 'none from GitHub'}; the rest from the Vercel project`);
  lines.push(`merge token: ${mergeTokenToPass(source).length ? 'from GitHub' : 'none'}`);
  const short = passed.find((name) => source[name].length < MIN_TOKEN_LENGTH);
  if (short) return fail(`${short} is shorter than ${MIN_TOKEN_LENGTH} characters`);
  return { ok: true, reason: 'action env', lines };
}

// The names VERCEL_GIT_COMMIT_SHA and VERCEL_GIT_COMMIT_MESSAGE are filled by Vercel
// during deploy. They are not in the Action environment yet, so this does not read them.
// It checks the SHA and the commit subject that deployArgs passes as git meta.
export function gitNamesVerdict(sha, message) {
  if (shaError(normalizeSha(sha))) return { ok: false, reason: 'the deploy SHA is not an exact 40-character SHA' };
  if (typeof message !== 'string' || message.trim() === '' || message.includes('\n') || message.includes('\r')) {
    return { ok: false, reason: 'the commit subject is empty, so VERCEL_GIT_COMMIT_MESSAGE cannot be set' };
  }
  return { ok: true, reason: 'sha and commit subject' };
}

export function preAliasVerdict({ deployment, sha, seatTokens = [] }) {
  const lines = [];
  const fail = (message) => ({ ok: false, lines: [...lines, `pre-alias: fail: ${message}`] });
  if (!deployment || typeof deployment !== 'object') return fail('deployment inspect was empty');
  if (deployment.readyState !== 'READY') return fail(`deployment readyState is ${safeState(deployment.readyState)}`);
  if (!(deployment.target == null || deployment.target === 'preview' || deployment.target === 'null')) return fail('deployment target is not preview');
  if (deployment.projectId !== PROJECT_ID) return fail('deployment is not collab-hub');
  if (deployment.team && deployment.team.id && deployment.team.id !== ORG_ID) return fail('deployment is not in the amberleaf team');

  const meta = deployment.meta && typeof deployment.meta === 'object' ? deployment.meta : {};
  if (meta.githubCommitRef !== 'playground') return fail('githubCommitRef is not playground');
  if (meta.githubCommitSha !== sha || meta.gitCommitSha !== sha) return fail('deployment meta commit does not match the SHA');
  if (meta.githubCommitOrg !== 'zu-dritt' || meta.githubCommitRepo !== 'trialog') return fail('github commit org or repo meta does not match');
  if (typeof meta.githubCommitMessage !== 'string' || meta.githubCommitMessage.trim() === '') return fail('githubCommitMessage is empty');

  const names = envNames(deployment.env);
  if (!names) return fail('runtime env names could not be read');
  for (const name of [...RUNTIME_NAMES, ...GIT_NAMES, ...seatTokens]) {
    if (!names.has(name)) return fail(`runtime env is missing ${name}`);
  }
  if (names.has('REFEREE_TOKEN')) return fail('runtime env includes REFEREE_TOKEN');
  const buildNames = envNames(deployment.build && deployment.build.env);
  if (buildNames && [...GIT_NAMES].some((name) => buildNames.has(name))) {
    for (const name of GIT_NAMES) {
      if (!buildNames.has(name)) return fail(`build env is missing ${name}`);
    }
  }

  lines.push('git-meta: ok');
  lines.push('pre-alias: ok');
  return { ok: true, lines };
}

/**
 * What the new deployment's hub says about its own setting, asked without a token before the alias
 * moves (1 Dec: a deploy went green although two seats shared a token, and the hub then answered 500
 * «… hold the same token» for every request). The hub reads its participants and tokens before it
 * looks at the request, so a request without a token answers 401 when the setting is usable and 500
 * with its configuration error when it isn't. Only that error refuses the alias; an answer that isn't
 * the hub's (a Vercel login in front of the preview, a timeout) is logged as not checked.
 */
export function hubConfigVerdict({ status, body }) {
  const error = body && typeof body === 'object' && typeof body.error === 'string' ? body.error : null;
  if (status === 401 && error !== null) return { ok: true, line: 'hub-config: ok' };
  if (status === 500 && error === HUB_MISCONFIGURED) {
    return { ok: false, line: 'hub-config: fail: the new deployment reports a configuration error (two seats with the same token, or a seat without one); see its function log' };
  }
  return { ok: true, line: `hub-config: not checked (the deployment answered ${Number.isInteger(status) ? status : 'nothing'}${error === null ? ', not the hub' : ''})` };
}

/** Asks the new deployment, without a token, so it answers with its setting's state (hubConfigVerdict). */
async function probeHubConfig(deploymentUrl) {
  try {
    const response = await fetch(new URL('/api/participants', deploymentUrl), { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(HUB_PROBE_MS) });
    const body = await response.json().catch(() => null);
    return hubConfigVerdict({ status: response.status, body });
  } catch {
    return hubConfigVerdict({ status: null, body: null });
  }
}

function commitSubject(sha) {
  const result = git(['log', '-1', '--format=%s', sha]);
  if (result.status !== 0) return '';
  return result.stdout.replace(/\r?\n$/, '');
}

/**
 * The schema brake, with its one way past (cards #2386, #2390; Grok, #2476). Without drift between
 * the aliased commit and the target it passes, and `acknowledge` is ignored. With drift it passes
 * only on a hand run (workflow_dispatch) whose acknowledge_schema is the full 40-character SHA being
 * deployed: the orchestrator names that exact commit in Main, and the dispatch carries it. A short
 * SHA, another SHA, a branch name, «true» or an empty value keep the brake on, and so does a push.
 */
export function schemaGate({ drift, event, acknowledge, sha }) {
  if (!drift || !drift.changed) return { ok: true, acknowledged: false };
  const reasons = (drift.reasons || []).join(', ');
  const named = normalizeSha(acknowledge);
  if (event === 'workflow_dispatch' && !shaError(sha) && !shaError(named) && named === sha) {
    return { ok: true, acknowledged: true, line: `schema: acknowledged by dispatch for ${sha}: ${reasons}` };
  }
  return { ok: false, acknowledged: false, message: `${reasons}.` };
}

function brake(message) {
  console.error(`schema brake: ${message} ${BRAKE}`);
  process.exit(1);
}

function refuse(message) {
  console.error(message);
  process.exit(1);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('expected JSON on stdin');
  }
}

async function vercelGet(pathname) {
  const url = new URL(pathname, 'https://api.vercel.com');
  if (!url.searchParams.has('teamId')) url.searchParams.set('teamId', ORG_ID);
  const response = await fetch(url, {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${process.env.VERCEL_TOKEN}`, Accept: 'application/json' },
  });
  const text = await response.text();
  if (!response.ok) return { ok: false, status: response.status };
  try {
    return { ok: true, status: response.status, body: JSON.parse(text) };
  } catch {
    return { ok: false, status: response.status };
  }
}

function runVercel(args) {
  return new Promise((resolve) => {
    const child = spawn('vercel', args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => resolve({ code: 127, out: '', err: String(error && error.message ? error.message : 'vercel failed to start') }));
    child.on('close', (code) => resolve({ code: code ?? 1, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') }));
  });
}

function printCommandOutput(result, subject) {
  const cleaned = redact(`${result.out}\n${result.err}`, { secrets: secretValues(), subjects: subject ? [subject] : [] });
  const lines = cleaned.split('\n');
  const shown = lines.length > 200 ? lines.slice(-200) : lines;
  if (lines.length > 200) console.log('vercel: showing the last 200 lines');
  const body = shown.join('\n').trim();
  if (body) console.log(body);
}

async function listCiRuns(sha) {
  if (!process.env.GITHUB_TOKEN) refuse('ci: GITHUB_TOKEN is missing; not deploying');
  const url = `https://api.github.com/repos/${REPOSITORY}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=50`;
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'trialog-playground-deploy',
    },
  });
  if (!response.ok) refuse(`ci: GitHub API returned ${response.status}; not deploying`);
  let body;
  try {
    body = await response.json();
  } catch {
    refuse('ci: GitHub API response was not JSON; not deploying');
  }
  return Array.isArray(body.workflow_runs) ? body.workflow_runs : [];
}

async function waitForCi(sha) {
  const deadline = Date.now() + CI_WAIT_MS;
  for (;;) {
    const decision = ciDecision(await listCiRuns(sha), sha);
    if (decision.state === 'ok') {
      console.log(`ci: ci.yml succeeded on ${sha}`);
      return;
    }
    if (decision.state === 'fail') refuse(`ci: ci.yml ${decision.conclusion} on ${sha}; not deploying`);
    if (Date.now() >= deadline) {
      refuse(`ci: ci.yml ${decision.state === 'missing' ? 'has no run' : 'did not finish'} on ${sha}; not deploying`);
    }
    console.log(decision.state === 'missing' ? `ci: waiting for ci.yml on ${sha}` : `ci: ci.yml is still running on ${sha}`);
    await sleep(CI_POLL_MS);
  }
}

async function waitUntilReady(host) {
  const deadline = Date.now() + READY_WAIT_MS;
  for (;;) {
    const got = await vercelGet(`/v13/deployments/${encodeURIComponent(host)}`);
    if (got.ok) {
      const state = got.body && got.body.readyState;
      if (state === 'READY') return got.body;
      if (state === 'ERROR' || state === 'CANCELED' || state === 'BLOCKED') refuse(`vercel: deployment ${safeState(state)}; not moving the alias`);
      console.log(`vercel: deployment ${safeState(state)}`);
    } else if (Date.now() >= deadline) {
      refuse(`vercel: deployment inspect returned ${got.status}; not moving the alias`);
    }
    if (Date.now() >= deadline) refuse('vercel: deployment did not become Ready; not moving the alias');
    await sleep(READY_POLL_MS);
  }
}

function requireSecrets() {
  const token = process.env.VERCEL_TOKEN;
  if (typeof token !== 'string' || token.trim() === '') refuse('fail: VERCEL_TOKEN is empty');
  const verdict = actionEnvVerdict(process.env);
  for (const line of verdict.lines) console.log(line);
  if (!verdict.ok) refuse(`fail: ${verdict.reason}`);
}

function fetchPlayground() {
  if (process.env.PLAYGROUND_NO_FETCH === '1') return;
  const result = git(['fetch', 'origin', 'playground']);
  if (result.status !== 0) refuse('refusing: could not fetch origin/playground');
}

function assertAncestor(sha) {
  const ref = process.env.PLAYGROUND_REF || 'origin/playground';
  const result = git(['merge-base', '--is-ancestor', sha, ref]);
  if (result.status !== 0) refuse(`refusing: ${sha} is not an ancestor of ${ref}`);
}

function checkoutSha(sha) {
  const result = git(['checkout', '--detach', sha]);
  if (result.status !== 0) refuse('refusing: could not check out the SHA');
  const head = git(['rev-parse', 'HEAD']);
  if (head.status !== 0 || head.stdout.trim() !== sha) refuse('refusing: checked out commit does not match the SHA');
  const gitDir = git(['rev-parse', '--git-dir']);
  if (gitDir.status !== 0 || gitDir.stdout.trim() === '') refuse('refusing: deploy needs a git checkout with .git');
}

function actionName() {
  if (process.env.EVENT_NAME === 'push') return 'deploy';
  const action = process.env.INPUT_ACTION || 'deploy';
  if (action === 'deploy' || action === 'rollback') return action;
  refuse('refusing: action must be deploy or rollback');
  return 'deploy';
}

async function run() {
  maskSecrets();
  const gate = shouldDeploy({ event: process.env.EVENT_NAME, autodeploy: process.env.PLAYGROUND_AUTODEPLOY });
  if (!gate.deploy) {
    console.log(gate.line);
    return 0;
  }
  if (process.env.GITHUB_REF !== 'refs/heads/playground') refuse('refusing: the job must run on refs/heads/playground');
  if (process.env.GITHUB_REPOSITORY !== REPOSITORY) refuse('refusing: this deploy only runs in zu-dritt/trialog');
  const action = actionName();
  const sha = normalizeSha(process.env.EVENT_NAME === 'workflow_dispatch' ? process.env.INPUT_SHA : process.env.GITHUB_SHA);
  const shape = shaError(sha);
  if (shape) refuse(shape);
  console.log(`playground: action=${action} sha=${sha}`);
  requireSecrets();
  fetchPlayground();
  assertAncestor(sha);
  checkoutSha(sha);
  const subject = commitSubject(sha);
  const gitNames = gitNamesVerdict(sha, subject);
  if (!gitNames.ok) refuse(`refusing: ${gitNames.reason}`);

  const alias = await vercelGet(`/v13/deployments/${encodeURIComponent(ALIAS)}`);
  const live = alias.ok ? aliasCommit(alias.body) : null;
  if (!live) brake('the commit of the aliased Playground deployment cannot be determined.');
  if (git(['cat-file', '-e', `${live}^{commit}`]).status !== 0) {
    brake(`the aliased Playground commit ${live} is not in this checkout, so the schema cannot be compared.`);
  }
  const drift = driftBetween(live, sha);
  const schema = schemaGate({ drift, event: process.env.EVENT_NAME, acknowledge: process.env.INPUT_ACKNOWLEDGE_SCHEMA, sha });
  if (!schema.ok) brake(schema.message);
  console.log(schema.acknowledged ? schema.line : `schema: no schema change versus ${live}`);

  await waitForCi(sha);

  // Check the ids the job passed in. Setting them first would hide a missing id
  // and then `vercel link` would run. The known ids are written only after they match,
  // so the preview deploy still sees the amberleaf collab-hub project.
  applyLinkPlan();
  process.env.VERCEL_ORG_ID = ORG_ID;
  process.env.VERCEL_PROJECT_ID = PROJECT_ID;

  const build = buildNumberOf(sha);
  if (!build) refuse('refusing: git cannot count the commits up to the SHA (a shallow checkout?), so the build number is unknown');
  console.log(`build: ${build}`);
  const args = deployArgs({ sha, message: subject, build });
  assertPreviewDeployArgs(args, secretValues());
  console.log('vercel: deploying preview');
  const deployed = await runVercel(args);
  if (deployed.code !== 0) {
    printCommandOutput(deployed, subject);
    refuse('vercel: deploy failed; not moving the alias');
  }

  // Parse the CLI's own output, not the redacted copy: redacting a commit subject such as
  // «production» would rewrite the JSON it is read from ("target": "production").
  const found = deploymentFromCli(`${deployed.out}\n${deployed.err}`);
  if (found.production) refuse('vercel: deploy reported production; not moving the alias');
  const lookup = found.id || found.url.replace(/^https:\/\//, '');
  if (!lookup) refuse('vercel: deploy did not report a deployment URL; not moving the alias');
  const deployment = await waitUntilReady(lookup);
  if (!deployment || typeof deployment.id !== 'string' || !/^dpl_[A-Za-z0-9]+$/.test(deployment.id)) {
    refuse('vercel: deployment id is not usable; not moving the alias');
  }
  const deploymentUrl = found.url || httpsUrl(deployment.url);
  if (!deploymentUrl) refuse('vercel: deployment URL is not a preview host; not moving the alias');
  console.log(`vercel: deployment ${deployment.id} is Ready`);

  const verdict = preAliasVerdict({ deployment, sha, seatTokens: optionalSecretsToPass() });
  for (const line of verdict.lines) console.log(line);
  if (!verdict.ok) refuse('pre-alias checks failed; the Playground alias was not moved');
  const hubConfig = await probeHubConfig(deploymentUrl);
  console.log(hubConfig.line);
  if (!hubConfig.ok) refuse('the new deployment\'s hub cannot run with its tokens; the Playground alias was not moved');

  const assigned = await runVercel(aliasArgs(deploymentUrl));
  printCommandOutput(assigned, subject);
  if (assigned.code !== 0) refuse('alias: vercel alias set failed');
  const confirmed = await vercelGet(`/v13/deployments/${encodeURIComponent(ALIAS)}`);
  if (!confirmed.ok || !confirmed.body || confirmed.body.id !== deployment.id) {
    refuse('alias: the Playground alias does not point at the new deployment');
  }
  console.log(`deployment: ${deployment.id}`);
  console.log(`url: ${deploymentUrl}`);
  console.log(`sha: ${sha}`);
  console.log(`alias: ${ALIAS}`);
  return 0;
}

async function command(name) {
  if (name === 'mask') {
    maskSecrets();
    return 0;
  }
  if (name === 'gate') {
    const gate = shouldDeploy({ event: process.env.EVENT_NAME, autodeploy: process.env.PLAYGROUND_AUTODEPLOY });
    writeOutput('deploy', gate.deploy ? 'true' : 'false');
    if (!gate.deploy) console.log(gate.line);
    return 0;
  }
  if (name === 'run') return run();
  if (name === 'check-participants') {
    const verdict = participantsVerdict(process.env.PARTICIPANTS);
    console.log(`participants: ${verdict.ok ? 'ok' : 'fail'}`);
    if (!verdict.ok) console.error(`fail: ${verdict.reason}`);
    return verdict.ok ? 0 : 1;
  }
  if (name === 'print-deploy-args') {
    const input = parseJson(await readStdin());
    const sha = normalizeSha(input.sha);
    const shape = shaError(sha);
    if (shape) refuse(shape);
    const gitNames = gitNamesVerdict(sha, input.message);
    if (!gitNames.ok) refuse(`refusing: ${gitNames.reason}`);
    const args = deployArgs({ sha, message: input.message, build: input.build });
    assertPreviewDeployArgs(args, secretValues());
    console.log(JSON.stringify(args));
    return 0;
  }
  if (name === 'print-link-args') {
    console.log(JSON.stringify(linkArgs()));
    return 0;
  }
  if (name === 'link-plan') {
    applyLinkPlan();
    return 0;
  }
  if (name === 'print-alias-args') {
    console.log(JSON.stringify(aliasArgs(process.argv[3] || '')));
    return 0;
  }
  if (name === 'assert-on-playground') {
    const sha = normalizeSha(process.argv[3] || '');
    const shape = shaError(sha);
    if (shape) refuse(shape);
    fetchPlayground();
    assertAncestor(sha);
    console.log(`sha: ${sha} is on ${process.env.PLAYGROUND_REF || 'origin/playground'}`);
    return 0;
  }
  if (name === 'schema-verdict') {
    const drift = schemaDrift(parseJson(await readStdin()));
    console.log(JSON.stringify(drift));
    return drift.changed ? 1 : 0;
  }
  if (name === 'schema-gate') {
    const input = parseJson(await readStdin());
    const gate = schemaGate({ drift: input.drift, event: input.event, acknowledge: input.acknowledge, sha: normalizeSha(input.sha) });
    if (!gate.ok) {
      console.error(`schema brake: ${gate.message} ${BRAKE}`);
      return 1;
    }
    console.log(gate.acknowledged ? gate.line : 'schema: unchanged');
    return 0;
  }
  if (name === 'schema-drift') {
    const live = normalizeSha(process.argv[3] || '');
    const target = normalizeSha(process.argv[4] || '');
    if (shaError(live) || shaError(target)) refuse('refusing: schema-drift needs two exact SHAs');
    const drift = driftBetween(live, target);
    if (drift.changed) {
      console.error(`schema brake: ${drift.reasons.join(', ')}. ${BRAKE}`);
      return 1;
    }
    console.log('schema: unchanged');
    return 0;
  }
  if (name === 'schema-markers') {
    const store = gitShow('HEAD', 'lib/store.ts');
    const shared = gitShow('HEAD', 'lib/shared.ts');
    const ok = schemaRegion(store) != null && schemaConstants(shared) != null;
    console.log(ok ? 'schema markers: ok' : 'schema markers: fail');
    return ok ? 0 : 1;
  }
  if (name === 'ci-decision') {
    const input = parseJson(await readStdin());
    const decision = ciDecision(input.runs, normalizeSha(input.sha));
    console.log(decision.state === 'fail' ? `fail ${decision.conclusion}` : decision.state);
    return 0;
  }
  if (name === 'alias-commit') {
    const sha = aliasCommit(parseJson(await readStdin()));
    console.log(sha || 'undetermined');
    return sha ? 0 : 1;
  }
  if (name === 'parse-deploy-url') {
    const found = deploymentFromCli(await readStdin());
    if (found.production) {
      console.log('production');
      return 1;
    }
    console.log(found.url || found.id || 'none');
    return found.url || found.id ? 0 : 1;
  }
  if (name === 'redact') {
    const input = parseJson(await readStdin());
    process.stdout.write(redact(input.text, { secrets: input.secrets || [], subjects: input.subjects || [] }));
    return 0;
  }
  if (name === 'before-deploy-verdict') {
    const input = parseJson(await readStdin());
    const envVerdict = actionEnvVerdict(input.env || {});
    for (const line of envVerdict.lines) console.log(line);
    if (!envVerdict.ok) {
      console.log(`before-deploy: fail: ${envVerdict.reason}`);
      return 1;
    }
    const gitNames = gitNamesVerdict(input.sha, input.message);
    if (!gitNames.ok) {
      console.log(`before-deploy: fail: ${gitNames.reason}`);
      return 1;
    }
    console.log('git-names: ok');
    console.log('before-deploy: ok');
    return 0;
  }
  if (name === 'hub-config-verdict') {
    const verdict = hubConfigVerdict(parseJson(await readStdin()));
    console.log(verdict.line);
    return verdict.ok ? 0 : 1;
  }
  if (name === 'pre-alias-verdict') {
    const input = parseJson(await readStdin());
    const seatTokens = Array.isArray(input.seatTokens) ? input.seatTokens.filter((name) => SEAT_TOKEN_NAMES.includes(name) || name === MERGE_TOKEN_NAME) : [];
    const verdict = preAliasVerdict({ deployment: input.deployment, sha: normalizeSha(input.sha), seatTokens });
    for (const line of verdict.lines) console.log(line);
    return verdict.ok ? 0 : 1;
  }
  console.error('usage: node scripts/playground-deploy.js <mask|gate|run>');
  return 2;
}

async function main() {
  try {
    const code = await command(process.argv[2]);
    process.exit(code ?? 0);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'playground deploy failed';
    console.error(redact(message, { secrets: secretValues() }));
    process.exit(1);
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry === fileURLToPath(import.meta.url)) main();

// Moving the checkout the supervisor runs from: the «Update» button on its page (card
// rm_3b3cf54e686afd07). It only ever moves HEAD, detached, to the commit the configured upstream
// branch points at, and only forward: the commit must have just been fetched from that branch,
// HEAD must be an ancestor of it and the working tree must be clean. Git runs with no shell, in
// the checkout, with HOME, PATH, USER, LANG and TMPDIR only. Nothing here throws, and a failure
// is a short fixed reason, never git's output (it could hold a path or an address).
import { execFile } from 'node:child_process';
import { buildLabel, pullRequestOf, versionLabel } from '../../lib/build.ts';
import { BRANCH_NAME, REMOTE_NAME, baseEnvironment } from './config.ts';

export interface Commit {
  /** The full commit id, 40 hex characters. */
  sha: string;
  /** The first line of the commit message, at most 120 characters. */
  subject: string;
}

export type VersionResult = { ok: true; current: Commit } | { ok: false; reason: string };
export type CheckResult =
  | { ok: true; current: Commit; latest: Commit; /** How many commits HEAD is behind upstream; 0 when diverged. */ behind: number; diverged: boolean }
  | { ok: false; reason: string };
export type ApplyResult = { ok: true; current: Commit } | { ok: false; reason: string };

export const GIT_TIMEOUT_MS = 15_000;
export const GIT_FETCH_TIMEOUT_MS = 60_000;
export const SUBJECT_MAX = 120;

const SHA = /^[0-9a-f]{40}$/;

/**
 * Runs `git <args>` with no shell and gives its stdout. Rejects on a start error, a non-zero exit
 * (the error's `code` is the exit code) or the timeout.
 */
export type GitRun = (args: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<string>;

/** No hooks and no fsmonitor program: the seats' agents work in this checkout as the same user and could leave either there. */
export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;

const runGit: GitRun = (args, opts) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [...NO_HOOKS, ...args],
      { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, timeout: opts.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'utf8' },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.end();
  });

export interface UpdateOptions {
  remote?: string;
  branch?: string;
  /** The environment git gets. Default: HOME, PATH, USER, LANG, TMPDIR of this process. */
  env?: Readonly<Record<string, string | undefined>>;
  run?: GitRun;
}

interface Git {
  (args: string[], timeoutMs?: number): Promise<string>;
}

function gitIn(checkout: string, opts: UpdateOptions): Git {
  // GIT_TERMINAL_PROMPT=0: a fetch that wants a password fails instead of waiting for one.
  const env = { ...baseEnvironment(opts.env ?? process.env), GIT_TERMINAL_PROMPT: '0' };
  const run = opts.run ?? runGit;
  return (args, timeoutMs = GIT_TIMEOUT_MS) => run(args, { cwd: checkout, env, timeoutMs });
}

function timedOut(e: unknown): boolean {
  const err = (e ?? {}) as { killed?: unknown; signal?: unknown };
  return err.killed === true || err.signal === 'SIGKILL';
}

/** The commit `rev` names, with its subject. Null when git cannot say. */
async function commitOf(git: Git, rev: string): Promise<Commit | null> {
  try {
    const out = await git(['show', '-s', '--format=%H%n%s', `${rev}^{commit}`]);
    const [sha = '', subject = ''] = out.split(/\r?\n/);
    if (!SHA.test(sha)) return null;
    return { sha, subject: subject.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, SUBJECT_MAX) };
  } catch {
    return null;
  }
}

/** True or false for «is `a` an ancestor of `b`» (exit 0 or 1); null when git fails otherwise. */
async function isAncestor(git: Git, a: string, b: string): Promise<boolean | null> {
  try {
    await git(['merge-base', '--is-ancestor', a, b]);
    return true;
  } catch (e) {
    return (e as { code?: unknown } | null)?.code === 1 ? false : null;
  }
}

/** HEAD's full commit id and subject. */
export async function currentVersion(checkout: string, opts: UpdateOptions = {}): Promise<VersionResult> {
  try {
    const current = await commitOf(gitIn(checkout, opts), 'HEAD');
    return current ? { ok: true, current } : { ok: false, reason: 'could not read the current commit' };
  } catch {
    return { ok: false, reason: 'could not read the current commit' };
  }
}

/**
 * What people call the commit `sha`, the way the hub's footer does: «Trialog v0.3 · build 302 · PR 300».
 * The version is the one in that commit's package.json, the build is the count of commits leading
 * up to it (the Playground's build number, scripts/playground-deploy.js) and the pull request is
 * read from its subject. The build is left out when git cannot count (or in a shallow clone, where
 * the count would be wrong); '' when the version is unknown. Never rejects.
 */
export async function buildName(checkout: string, sha: unknown, opts: UpdateOptions = {}): Promise<string> {
  try {
    if (typeof sha !== 'string' || !SHA.test(sha)) return '';
    const git = gitIn(checkout, opts);
    let version = '';
    try {
      const pkg = JSON.parse(await git(['show', `${sha}:package.json`])) as { version?: unknown };
      if (typeof pkg.version === 'string') version = versionLabel(pkg.version);
    } catch {
      return '';
    }
    let build = '';
    try {
      if ((await git(['rev-parse', '--is-shallow-repository'])).trim() === 'false') {
        const counted = (await git(['rev-list', '--count', sha])).trim();
        if (/^[1-9]\d{0,6}$/.test(counted)) build = counted;
      }
    } catch {
      // No build number then.
    }
    const commit = await commitOf(git, sha);
    return buildLabel(version, build, commit ? pullRequestOf(commit.subject) : '');
  } catch {
    return '';
  }
}

/**
 * Fetches the one upstream branch into its remote-tracking ref and compares HEAD with it.
 * `diverged` means HEAD is not an ancestor of the upstream commit: no update is offered then.
 */
export async function checkForUpdate(checkout: string, opts: UpdateOptions = {}): Promise<CheckResult> {
  try {
    const remote = opts.remote ?? 'origin';
    const branch = opts.branch ?? 'playground';
    if (!REMOTE_NAME.test(remote) || !BRANCH_NAME.test(branch)) return { ok: false, reason: 'not a valid remote or branch name' };
    const git = gitIn(checkout, opts);
    const current = await commitOf(git, 'HEAD');
    if (!current) return { ok: false, reason: 'could not read the current commit' };
    const upstream = `refs/remotes/${remote}/${branch}`;
    try {
      // The refspec is spelled out, so the result does not hang on the checkout's own fetch settings,
      // and it is read back from the ref, not from FETCH_HEAD, which any other fetch in the checkout rewrites.
      await git(['fetch', '--no-tags', '--no-recurse-submodules', remote, `+refs/heads/${branch}:${upstream}`], GIT_FETCH_TIMEOUT_MS);
    } catch (e) {
      return { ok: false, reason: timedOut(e) ? `the fetch did not answer within ${Math.round(GIT_FETCH_TIMEOUT_MS / 1000)} s` : 'the fetch failed' };
    }
    const latest = await commitOf(git, upstream);
    if (!latest) return { ok: false, reason: 'could not read the upstream commit' };
    const forward = await isAncestor(git, current.sha, latest.sha);
    if (forward === null) return { ok: false, reason: 'could not compare with upstream' };
    if (!forward) return { ok: true, current, latest, behind: 0, diverged: true };
    let behind: number;
    try {
      behind = Number((await git(['rev-list', '--count', `${current.sha}..${latest.sha}`])).trim());
    } catch {
      return { ok: false, reason: 'could not compare with upstream' };
    }
    if (!Number.isInteger(behind) || behind < 0) return { ok: false, reason: 'could not compare with upstream' };
    return { ok: true, current, latest, behind, diverged: false };
  } catch {
    return { ok: false, reason: 'the update check failed' };
  }
}

/**
 * Moves HEAD, detached, to `sha`. It fetches first and refuses unless `sha` is 40 hex characters,
 * is the commit the upstream branch points at right now, is ahead of HEAD on the same history, and
 * no tracked file is changed. Then `git checkout --detach <sha>`, and nothing else: no pull, no
 * reset, no clean.
 */
export async function applyUpdate(checkout: string, sha: unknown, opts: UpdateOptions = {}): Promise<ApplyResult> {
  try {
    if (typeof sha !== 'string' || !SHA.test(sha)) return { ok: false, reason: 'not a full commit id' };
    const check = await checkForUpdate(checkout, opts);
    if (!check.ok) return check;
    if (check.latest.sha !== sha) return { ok: false, reason: 'not the latest upstream commit' };
    if (check.diverged) return { ok: false, reason: 'the checkout is not on the upstream history' };
    if (check.behind === 0) return { ok: false, reason: 'already on that commit' };
    const git = gitIn(checkout, opts);
    let dirty: string;
    try {
      dirty = await git(['status', '--porcelain', '--untracked-files=no']);
    } catch {
      return { ok: false, reason: 'could not read the state of the checkout' };
    }
    if (dirty.trim()) return { ok: false, reason: 'the checkout has local changes' };
    try {
      await git(['checkout', '--detach', sha]);
    } catch {
      return { ok: false, reason: 'the checkout failed' };
    }
    const now = await commitOf(git, 'HEAD');
    if (!now || now.sha !== sha) return { ok: false, reason: 'the checkout did not move to that commit' };
    return { ok: true, current: now };
  } catch {
    return { ok: false, reason: 'the update failed' };
  }
}

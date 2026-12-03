import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig, type SupervisorConfig } from '../connectors/supervisor/config.ts';
import { PAGE } from '../connectors/supervisor/page.ts';
import { Supervisor } from '../connectors/supervisor/supervisor.ts';
import { applyUpdate, buildName, checkForUpdate, currentVersion, type CheckResult, type GitRun } from '../connectors/supervisor/update.ts';

const STANDIN = resolve('tests/fixtures/supervisor-seat-standin.mjs');

// Git for the tests: no global or system config (no signing, no hooks path, no other identity).
const HOME = mkdtempSync(join(tmpdir(), 'update-home-'));
const ENV: Record<string, string> = { PATH: process.env.PATH ?? '', HOME, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, env: ENV as NodeJS.ProcessEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// What update.ts gets: it keeps HOME and PATH only, so git finds no config in the empty HOME.
const opts = { env: ENV };

interface Repos {
  /** Where upstream commits are made and pushed from. */
  work: string;
  /** The supervisor's checkout: a clone of the bare upstream, on a detached HEAD. */
  checkout: string;
  /** Makes a commit upstream and gives its id. */
  push: (subject: string) => string;
  head: () => string;
}

function repos(): Repos {
  const root = mkdtempSync(join(tmpdir(), 'update-'));
  const upstream = join(root, 'upstream.git');
  const work = join(root, 'work');
  const checkout = join(root, 'checkout');
  git(root, 'init', '--quiet', '--bare', '--initial-branch=playground', upstream);
  git(root, 'init', '--quiet', '--initial-branch=playground', work);
  git(work, 'remote', 'add', 'origin', upstream);
  let n = 0;
  const push = (subject: string): string => {
    n += 1;
    writeFileSync(join(work, 'file.txt'), `${n}\n`);
    git(work, 'add', 'file.txt');
    git(work, 'commit', '--quiet', '-m', subject);
    git(work, 'push', '--quiet', 'origin', 'playground');
    return git(work, 'rev-parse', 'HEAD');
  };
  push('first commit');
  git(root, 'clone', '--quiet', upstream, checkout);
  git(checkout, 'checkout', '--quiet', '--detach');
  return { work, checkout, push, head: () => git(checkout, 'rev-parse', 'HEAD') };
}

const detached = (checkout: string): boolean => {
  try {
    git(checkout, 'symbolic-ref', '-q', 'HEAD');
    return false;
  } catch {
    return true;
  }
};

describe('the checkout version and the look for a newer one', () => {
  it('names a commit as the hub does: version, build and pull request', async () => {
    const r = repos();
    expect(await buildName(r.checkout, r.head(), opts)).toBe(''); // no package.json: no version, no name
    writeFileSync(join(r.work, 'package.json'), JSON.stringify({ version: '0.3.0' }));
    git(r.work, 'add', 'package.json');
    const second = r.push('A squash merge (#300)');
    const third = r.push('a plain commit');
    expect(await buildName(r.checkout, second, opts)).toBe(''); // not fetched yet
    await checkForUpdate(r.checkout, opts);
    expect(await buildName(r.checkout, second, opts)).toBe('Trialog v0.3 · build 2 · PR 300');
    expect(await buildName(r.checkout, third, opts)).toBe('Trialog v0.3 · build 3');
    expect(await buildName(r.checkout, 'HEAD', opts)).toBe('');
    expect(await buildName(join(r.checkout, 'nowhere'), second, opts)).toBe('');
    // A shallow clone cannot count: the build is left out.
    const shallow = join(r.checkout, '..', 'shallow');
    git(join(r.checkout, '..'), 'clone', '--quiet', '--depth', '1', `file://${join(r.checkout, '..', 'upstream.git')}`, shallow);
    expect(await buildName(shallow, third, opts)).toBe('Trialog v0.3');
    git(r.work, 'rm', '--quiet', 'package.json');
    writeFileSync(join(r.work, 'package.json'), 'not json');
    git(r.work, 'add', 'package.json');
    const broken = r.push('broken package (#9)');
    await checkForUpdate(r.checkout, opts);
    expect(await buildName(r.checkout, broken, opts)).toBe('');
  });

  it('names HEAD with its subject, cut to 120 characters', async () => {
    const r = repos();
    expect(await currentVersion(r.checkout, opts)).toEqual({ ok: true, current: { sha: r.head(), subject: 'first commit' } });
    git(r.checkout, 'commit', '--quiet', '--allow-empty', '-m', `${'x'.repeat(200)}\n\nbody`);
    const long = await currentVersion(r.checkout, opts);
    expect(long.ok && long.current.subject).toBe('x'.repeat(120));
    expect(await currentVersion(join(r.checkout, 'nowhere'), opts)).toEqual({ ok: false, reason: 'could not read the current commit' });
  });

  it('is up to date, then behind by two', async () => {
    const r = repos();
    const first = r.head();
    expect(await checkForUpdate(r.checkout, opts)).toEqual({
      ok: true, current: { sha: first, subject: 'first commit' }, latest: { sha: first, subject: 'first commit' }, behind: 0, diverged: false,
    });
    r.push('second commit');
    const third = r.push('third commit');
    expect(await checkForUpdate(r.checkout, opts)).toEqual({
      ok: true, current: { sha: first, subject: 'first commit' }, latest: { sha: third, subject: 'third commit' }, behind: 2, diverged: false,
    });
    // Looking moves nothing.
    expect(r.head()).toBe(first);
  });

  it('reports a checkout with its own commit as diverged, and refuses to move it', async () => {
    const r = repos();
    git(r.checkout, 'commit', '--quiet', '--allow-empty', '-m', 'a local commit');
    const local = r.head();
    const latest = r.push('second commit');
    expect(await checkForUpdate(r.checkout, opts)).toMatchObject({ ok: true, diverged: true, behind: 0, latest: { sha: latest } });
    expect(await applyUpdate(r.checkout, latest, opts)).toEqual({ ok: false, reason: 'the checkout is not on the upstream history' });
    expect(r.head()).toBe(local);
  });

  it('refuses a remote or branch name that is not a plain name, before git runs', async () => {
    const calls: string[][] = [];
    const run: GitRun = async (args) => {
      calls.push(args);
      return '';
    };
    for (const bad of [{ remote: '--upload-pack=touch x' }, { remote: 'file:///tmp/x' }, { remote: '' }, { branch: '-f' }, { branch: 'a..b' }, { branch: 'a b' }, { branch: 'x:refs/heads/main' }, { branch: 'a@{1}' }, { branch: '/a' }, { branch: 'a/' }]) {
      expect(await checkForUpdate('/nowhere', { ...bad, run }), JSON.stringify(bad)).toEqual({ ok: false, reason: 'not a valid remote or branch name' });
    }
    expect(calls).toEqual([]);
    expect(() => parseConfig(example({ remote: '--upload-pack=x' }))).toThrow(/update\.remote/);
    expect(() => parseConfig(example({ branch: 'a..b' }))).toThrow(/update\.branch/);
  });

  it('gives a short fixed reason, never what git printed', async () => {
    const r = repos();
    const real = r.head();
    const failing = (at: string, error: object): GitRun => async (args) => {
      if (args[0] === at) throw Object.assign(new Error('fatal: very-secret-detail in /Users/someone'), error);
      return `${real}\nsubject\n`;
    };
    expect(await checkForUpdate(r.checkout, { run: failing('fetch', { code: 128 }) })).toEqual({ ok: false, reason: 'the fetch failed' });
    expect(await checkForUpdate(r.checkout, { run: failing('fetch', { killed: true }) })).toEqual({ ok: false, reason: 'the fetch did not answer within 60 s' });
    expect(await checkForUpdate(r.checkout, { run: failing('merge-base', { code: 128 }) })).toEqual({ ok: false, reason: 'could not compare with upstream' });
    expect(await checkForUpdate(r.checkout, { run: failing('show', { code: 128 }) })).toEqual({ ok: false, reason: 'could not read the current commit' });
    // The real thing, with a remote that is not there.
    expect(await checkForUpdate(r.checkout, { ...opts, remote: 'elsewhere' })).toEqual({ ok: false, reason: 'the fetch failed' });
  });

  it('runs git in the checkout with HOME, PATH, USER, LANG and TMPDIR only, and fetches one branch into its own ref', async () => {
    const seen: { args: string[]; cwd: string; env: Record<string, string> }[] = [];
    const sha = 'a'.repeat(40);
    const run: GitRun = async (args, o) => {
      seen.push({ args, cwd: o.cwd, env: o.env });
      return args[0] === 'rev-list' ? '0\n' : `${sha}\nsubject\n`;
    };
    await checkForUpdate('/the/checkout', { run, env: { HOME: '/h', PATH: '/p', SECRET_TOKEN: 'x', GIT_SSH_COMMAND: 'evil' } });
    expect(seen.every((s) => s.cwd === '/the/checkout')).toBe(true);
    expect(seen[0].env).toEqual({ HOME: '/h', PATH: '/p', GIT_TERMINAL_PROMPT: '0' });
    expect(seen.find((s) => s.args[0] === 'fetch')?.args).toEqual(['fetch', '--no-tags', '--no-recurse-submodules', 'origin', '+refs/heads/playground:refs/remotes/origin/playground']);
    // Nothing that changes the working tree or history is part of a look.
    expect(seen.map((s) => s.args[0]).sort()).toEqual(['fetch', 'merge-base', 'rev-list', 'show', 'show']);
  });
});

describe('applying an update', () => {
  it('moves HEAD, detached, to the upstream commit, and leaves untracked files alone', async () => {
    const r = repos();
    r.push('second commit');
    const latest = r.push('third commit');
    writeFileSync(join(r.checkout, 'untracked.txt'), 'mine\n');
    expect(await applyUpdate(r.checkout, latest, opts)).toEqual({ ok: true, current: { sha: latest, subject: 'third commit' } });
    expect(r.head()).toBe(latest);
    expect(detached(r.checkout)).toBe(true);
    expect(git(r.checkout, 'status', '--porcelain')).toBe('?? untracked.txt');
    // A second time there is nothing to move to.
    expect(await applyUpdate(r.checkout, latest, opts)).toEqual({ ok: false, reason: 'already on that commit' });
  });

  it('refuses a dirty tree', async () => {
    const r = repos();
    const first = r.head();
    const latest = r.push('second commit');
    writeFileSync(join(r.checkout, 'file.txt'), 'edited here\n');
    expect(await applyUpdate(r.checkout, latest, opts)).toEqual({ ok: false, reason: 'the checkout has local changes' });
    expect(r.head()).toBe(first);
    // A staged change counts too.
    git(r.checkout, 'add', 'file.txt');
    expect(await applyUpdate(r.checkout, latest, opts)).toEqual({ ok: false, reason: 'the checkout has local changes' });
    expect(r.head()).toBe(first);
  });

  it('refuses a commit that is not the upstream one: an older one, an unknown one, one on another branch', async () => {
    const r = repos();
    const first = r.head();
    const second = r.push('second commit');
    r.push('third commit');
    // On another branch of the same remote: fetched by nobody, and refused by its id.
    git(r.work, 'checkout', '--quiet', '-b', 'other');
    git(r.work, 'commit', '--quiet', '--allow-empty', '-m', 'on another branch');
    git(r.work, 'push', '--quiet', 'origin', 'other');
    const other = git(r.work, 'rev-parse', 'HEAD');
    for (const sha of [second, first, other, 'f'.repeat(40)]) {
      expect(await applyUpdate(r.checkout, sha, opts), sha).toEqual({ ok: false, reason: 'not the latest upstream commit' });
    }
    expect(r.head()).toBe(first);
  });

  it('refuses a malformed commit id before git runs', async () => {
    const calls: string[][] = [];
    const run: GitRun = async (args) => {
      calls.push(args);
      return '';
    };
    for (const bad of ['', 'abc1234', 'A'.repeat(40), 'a'.repeat(41), `${'a'.repeat(39)}\n`, 'origin/playground', 'HEAD', '--detach', `${'a'.repeat(40)} --force`, null, 7, ['a'.repeat(40)], { sha: 'a'.repeat(40) }]) {
      expect(await applyUpdate('/nowhere', bad, { run }), String(bad)).toEqual({ ok: false, reason: 'not a full commit id' });
    }
    expect(calls).toEqual([]);
  });

  it('runs one checkout --detach and nothing stronger', async () => {
    const r = repos();
    const latest = r.push('second commit');
    const seen: string[][] = [];
    const run: GitRun = async (args, o) => {
      seen.push(args);
      return execFileSync('git', args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    };
    expect((await applyUpdate(r.checkout, latest, { ...opts, run })).ok).toBe(true);
    expect(seen.filter((a) => a[0] === 'checkout')).toEqual([['checkout', '--detach', latest]]);
    expect(seen.map((a) => a[0]).filter((c) => !['show', 'fetch', 'merge-base', 'rev-list', 'status', 'checkout'].includes(c))).toEqual([]);
    expect(seen.find((a) => a[0] === 'status')).toEqual(['status', '--porcelain', '--untracked-files=no']);
  });
});

function example(update?: unknown): Record<string, unknown> {
  return {
    hubUrl: 'https://hub.example',
    checkout: '/Users/seat/trialog',
    stateDir: '/Users/seat/.trialog-seats',
    port: 4550,
    shared: { runsPerDay: 50, chfPerRun: 0 },
    ...(update === undefined ? {} : { update }),
    seats: [{ name: 'google', tokenFile: '/Users/seat/tokens/google', model: 'gemini-4-neon-medium', runsPerDay: 10, consolePort: 4547 }],
  };
}

describe('update config', () => {
  it('is on by default: origin, playground, hourly', () => {
    expect(parseConfig(example()).update).toEqual({ enabled: true, remote: 'origin', branch: 'playground', checkEveryMinutes: 60 });
    expect(parseConfig(example({ enabled: false, remote: 'upstream', branch: 'release/v0.3', checkEveryMinutes: 15 })).update)
      .toEqual({ enabled: false, remote: 'upstream', branch: 'release/v0.3', checkEveryMinutes: 15 });
  });

  it('refuses a wrong type and an interval outside 15 to 1440 minutes', () => {
    expect(() => parseConfig(example('off'))).toThrow(/update must be an object/);
    expect(() => parseConfig(example({ enabled: 'yes' }))).toThrow(/update\.enabled/);
    expect(() => parseConfig(example({ remote: 7 }))).toThrow(/update\.remote/);
    expect(() => parseConfig(example({ branch: '' }))).toThrow(/update\.branch/);
    for (const n of [14, 1441, 30.5, '60']) expect(() => parseConfig(example({ checkEveryMinutes: n }))).toThrow(/update\.checkEveryMinutes/);
  });
});

describe('the supervisor, with a checkout that can be updated', () => {
  let sup: Supervisor | null = null;
  afterEach(async () => {
    await sup?.stop();
    sup = null;
  });

  function config(dir: string, checkout: string, enabled = true, rooms = ['main']): SupervisorConfig {
    return {
      hubUrl: 'http://127.0.0.1:9',
      checkout,
      stateDir: dir,
      port: 0,
      agent: 'agy',
      envFile: null,
      shared: { runsPerDay: 5, chfPerRun: 0 },
      quota: { everyMinutes: 15, enabled: false },
      update: { enabled, remote: 'origin', branch: 'playground', checkEveryMinutes: 60 },
      seats: [{ name: 'google', tokenFile: '/nowhere', model: 'gemini-4-neon-medium', runsPerDay: 10, wake: 'all', rooms, consolePort: 4641, hubTools: true }],
    };
  }
  const seatCommand = () => ({ command: process.execPath, args: [STANDIN] });

  async function until(check: () => boolean, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const begin = async (r: Repos, more: { enabled?: boolean; exits?: number[]; rooms?: string[]; exitDeadlineMs?: number } = {}): Promise<{ dir: string; base: string; key: string }> => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-update-'));
    sup = new Supervisor(config(dir, r.checkout, more.enabled ?? true, more.rooms), { seatCommand, env: ENV, clock: () => new Date('2026-12-02T09:00:00Z'), exit: (code) => void more.exits?.push(code), exitDeadlineMs: more.exitDeadlineMs });
    await sup.start();
    return { dir, base: `http://127.0.0.1:${sup.port}`, key: new URL(sup.pageUrl).searchParams.get('k')! };
  };

  it('carries the version in status(): the commit it is on, the newest upstream, and how far behind', async () => {
    const r = repos();
    const first = r.head();
    r.push('second commit');
    const third = r.push('third commit');
    const { base, key } = await begin(r);
    await until(() => sup!.status().version.checkedAt !== null);
    const version = {
      enabled: true, branch: 'playground', current: { sha: first, subject: 'first commit' }, name: '', latest: { sha: third, subject: 'third commit' }, latestName: '',
      behind: 2, diverged: false, checkedAt: '2026-12-02T09:00:00.000Z', error: null,
    };
    expect(sup!.status().version).toEqual(version);
    expect(sup!.status().hub).toBe('http://127.0.0.1:9');
    expect((await (await fetch(`${base}/status`, { headers: { 'X-Page-Key': key } })).json()).version).toEqual(version);

    // «Check now»: only with the header, and it sees a commit made since.
    expect((await fetch(`${base}/update/check?k=${key}`, { method: 'POST' })).status).toBe(403);
    expect((await fetch(`${base}/update/check`, { headers: { 'X-Page-Key': key } })).status).toBe(404);
    const fourth = r.push('fourth commit');
    const checked = await fetch(`${base}/update/check`, { method: 'POST', headers: { 'X-Page-Key': key } });
    expect(checked.status).toBe(200);
    expect(await checked.json()).toMatchObject({ ok: true, version: { behind: 3, latest: { sha: fourth, subject: 'fourth commit' } } });
    expect(r.head()).toBe(first);
  });

  it('keeps the last good result when a look fails, and says a diverged checkout is one', async () => {
    const r = repos();
    const first = r.head();
    const second = r.push('second commit');
    await begin(r);
    await until(() => sup!.status().version.checkedAt !== null);
    git(r.checkout, 'remote', 'set-url', 'origin', join(r.checkout, 'gone.git'));
    await sup!.checkUpdate();
    expect(sup!.status().version).toMatchObject({ error: 'the fetch failed', current: { sha: first }, latest: { sha: second }, behind: 1 });
    git(r.checkout, 'remote', 'set-url', 'origin', join(r.checkout, '..', 'upstream.git'));
    git(r.checkout, 'commit', '--quiet', '--allow-empty', '-m', 'a local commit');
    await sup!.checkUpdate();
    expect(sup!.status().version).toMatchObject({ error: null, diverged: true, behind: 0, current: { subject: 'a local commit' } });
  });

  it('never runs two looks at once, and survives one that throws', async () => {
    const r = repos();
    const sha = r.head();
    let looks = 0;
    let release: (c: CheckResult) => void = () => undefined;
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-update-'));
    sup = new Supervisor(config(dir, r.checkout), {
      seatCommand,
      env: ENV,
      update: {
        check: () => {
          looks += 1;
          if (looks === 2) throw new Error('very-secret');
          return new Promise<CheckResult>((done) => { release = done; });
        },
      },
    });
    await sup.start();
    await until(() => looks === 1);
    const again = sup.checkUpdate();
    void sup.checkUpdate();
    expect(looks).toBe(1);
    release({ ok: true, current: { sha, subject: 's' }, latest: { sha, subject: 's' }, behind: 0, diverged: false });
    await again;
    expect(sup.status().version).toMatchObject({ behind: 0, error: null });
    await sup.checkUpdate();
    expect(looks).toBe(2);
    expect(sup.status().version.error).toBe('the update check failed');
  });

  it('applies an update only with the X-Page-Key header, not while a seat is mid-turn, and then exits once', async () => {
    const r = repos();
    const first = r.head();
    const second = r.push('second commit');
    const latest = r.push('third commit');
    const exits: number[] = [];
    const { dir, base, key } = await begin(r, { exits });
    await until(() => sup!.status().version.checkedAt !== null && sup!.status().seats[0].state === 'up');
    const apply = (body: unknown, headers: Record<string, string> = { 'X-Page-Key': key }, path = '/update/apply') =>
      fetch(`${base}${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

    // The key: the header and nothing else.
    for (const [headers, path] of [[{}, '/update/apply'], [{}, `/update/apply?k=${key}`], [{ Cookie: `sv=${key}` }, '/update/apply'], [{ 'X-Page-Key': '0'.repeat(48) }, '/update/apply']] as const) {
      const res = await apply({ sha: latest }, headers, path);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'needs the X-Page-Key header' });
    }
    // The body: a full commit id and nothing else.
    for (const body of ['', 'not json', '[]', {}, { sha: 'origin/playground' }, { sha: latest.slice(0, 12) }, { sha: latest.toUpperCase() }, { sha: [latest] }]) {
      expect((await apply(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await apply({ sha: latest, pad: 'x'.repeat(2000) })).status).toBe(413);
    expect((await fetch(`${base}/update/apply`, { headers: { 'X-Page-Key': key } })).status).toBe(404);
    // A commit that is not the newest upstream one is refused by update.ts.
    const older = await apply({ sha: second });
    expect(older.status).toBe(409);
    expect(await older.json()).toEqual({ ok: false, error: 'not the latest upstream commit' });

    // A seat in the middle of a turn: refused, naming the seat.
    const events = join(dir, 'seats', 'google', 'events.jsonl');
    appendFileSync(events, `${JSON.stringify({ at: new Date().toISOString(), kind: 'turn', ids: [2399] })}\n`);
    const busy = await apply({ sha: latest });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ ok: false, error: 'a seat is in the middle of a turn', seat: 'google' });
    // «force» must be exactly true.
    expect((await apply({ sha: latest, force: 'true' })).status).toBe(409);
    expect(r.head()).toBe(first);
    expect(exits).toEqual([]);
    expect(sup!.status().seats[0].state).toBe('up');

    // The turn ends: the update goes through, the seats are stopped, and the process is asked to exit, once, with 0.
    appendFileSync(events, `${JSON.stringify({ at: new Date().toISOString(), kind: 'done' })}\n`);
    const done = await apply({ sha: latest });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ ok: true });
    await until(() => exits.length > 0);
    expect(exits).toEqual([0]);
    expect(r.head()).toBe(latest);
    expect(detached(r.checkout)).toBe(true);
    expect(sup!.status().seats[0].state).toBe('stopped');
    await new Promise((res) => setTimeout(res, 100));
    expect(exits).toEqual([0]);
  });

  it('goes through mid-turn with "force": true', async () => {
    const r = repos();
    const latest = r.push('second commit');
    const exits: number[] = [];
    const { dir, base, key } = await begin(r, { exits });
    await until(() => sup!.status().seats[0].state === 'up');
    appendFileSync(join(dir, 'seats', 'google', 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), kind: 'turn', ids: [1] })}\n`);
    const res = await fetch(`${base}/update/apply`, { method: 'POST', headers: { 'X-Page-Key': key }, body: JSON.stringify({ sha: latest, force: true }) });
    expect(res.status).toBe(200);
    await until(() => exits.length > 0);
    expect(exits).toEqual([0]);
    expect(r.head()).toBe(latest);
  });

  it('ends the process at the deadline when a seat will not stop, so launchd always starts the new code, and only once', async () => {
    const r = repos();
    const latest = r.push('second commit');
    const exits: number[] = [];
    const { base, key } = await begin(r, { exits, rooms: ['main', 'stubborn'], exitDeadlineMs: 300 });
    await until(() => sup!.status().seats[0].state === 'up');
    const pid = sup!.status().seats[0].pid!;
    const started = Date.now();
    const res = await fetch(`${base}/update/apply`, { method: 'POST', headers: { 'X-Page-Key': key }, body: JSON.stringify({ sha: latest }) });
    expect(res.status).toBe(200);
    // The seat ignores SIGTERM, so stop() would wait the full 10 s grace; the deadline ends the process long before.
    await until(() => exits.length > 0, 5_000);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(exits).toEqual([0]);
    expect(r.head()).toBe(latest);
    // The stop finishes later (here: the seat is killed by hand); that does not exit a second time.
    process.kill(pid, 'SIGKILL');
    await until(() => sup!.status().seats[0].state === 'stopped');
    await new Promise((res) => setTimeout(res, 100));
    expect(exits).toEqual([0]);
  });

  it('with update.enabled false: shows the commit it is on, fetches nothing, and answers 404 to check and apply', async () => {
    const r = repos();
    const first = r.head();
    const latest = r.push('second commit');
    const exits: number[] = [];
    const { base, key } = await begin(r, { enabled: false, exits });
    await until(() => sup!.status().version.current !== null);
    await sup!.checkUpdate();
    expect(sup!.status().version).toEqual({ enabled: false, branch: 'playground', current: { sha: first, subject: 'first commit' }, name: '', latest: null, latestName: '', behind: 0, diverged: false, checkedAt: null, error: null });
    for (const path of ['/update/check', '/update/apply']) {
      expect((await fetch(`${base}${path}`, { method: 'POST', headers: { 'X-Page-Key': key }, body: JSON.stringify({ sha: latest, force: true }) })).status).toBe(404);
      expect((await fetch(`${base}${path}`, { method: 'POST', body: '{}' })).status).toBe(403);
    }
    expect(r.head()).toBe(first);
    expect(exits).toEqual([]);
  });
});

describe('the page: version line and Update button', () => {
  const script = /<script>([\s\S]*)<\/script>/.exec(PAGE)?.[1] ?? '';

  it('has a script that parses', () => {
    expect(script.length).toBeGreaterThan(1000);
    // Compiled, not run: a syntax error anywhere in the page script throws here.
    expect(() => new Function(script)).not.toThrow();
  });

  it('shows the version under the heading, asks before updating, and waits for the new commit', () => {
    expect(PAGE.indexOf('id="ver"')).toBeGreaterThan(PAGE.indexOf('<h1>'));
    expect(PAGE.indexOf('id="ver"')).toBeLessThan(PAGE.indexOf('id="quota"'));
    expect(PAGE).toContain("'Version: <code>' + esc(v.current.sha.slice(0, 7)) + '</code> · ' + esc(v.current.subject)");
    expect(PAGE).toContain("'<b>' + esc(v.name) + '</b> · ' + esc(bare(v.current.subject)) + ' · <code>'");
    expect(PAGE).toContain("' newer on ' + esc(v.branch) + ':</b> '");
    expect(PAGE).toContain("' <button onclick=\"update()\">Update</button>'");
    expect(PAGE).toContain('<button onclick="check()">Check now</button>');
    expect(PAGE).toContain("confirm('Update the seats to ' + (ver.latestName || sha.slice(0, 7)) + ' and restart them?')");
    expect(PAGE).toContain("fetch('/update/apply', { method: 'POST', headers: H,");
    expect(PAGE).toContain('restarting…');
    expect(PAGE).toContain('restart the supervisor by hand');
    expect(PAGE).toContain('v.current.sha === moving');
    expect(PAGE).not.toMatch(/https?:\/\//);
  });

  it('reloads itself once the new version answers, so the new code\'s page shows, and says so once after the reload', () => {
    const source = /const FULL = [\s\S]*?\nfunction restarting\(\) \{[\s\S]*?\n\}/.exec(script)?.[0] ?? '';
    const esc = /const esc = .*/.exec(script)?.[0] ?? '';
    const page = (stored: Record<string, string>) => {
      const msg = { textContent: '' };
      const reloads: number[] = [];
      const sessionStorage = {
        getItem: (k: string) => stored[k] ?? null,
        setItem: (k: string, v: string) => void (stored[k] = v),
        removeItem: (k: string) => void delete stored[k],
      };
      const run = new Function('document', 'location', 'sessionStorage', `${esc}\nconst hm = () => '10:00';\n${source}\nreturn { version, move: (sha) => { moving = sha; movingSince = Date.now(); } };`);
      const api = run({ getElementById: (id: string) => (id === 'msg' ? msg : {}) }, { reload: () => reloads.push(1) }, sessionStorage) as { version: (v: unknown) => string; move: (sha: string) => void };
      return { ...api, msg, reloads, stored };
    };
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const v = (sha: string) => ({ enabled: true, branch: 'playground', current: { sha, subject: 's' }, name: sha === b ? 'Trialog v0.3 · build 311 · PR 310' : '', latest: { sha: b, subject: 's' }, behind: 0, diverged: false, checkedAt: null, error: null });

    const before = page({});
    before.move(b);
    // The old process still answers with the old commit while it stops the seats: keep waiting, no reload.
    expect(before.version(v(a))).toContain('restarting…');
    expect(before.reloads).toEqual([]);
    // The new process answers with the new commit: the tab loads the new page, and leaves the note for it.
    before.version(v(b));
    expect(before.reloads).toEqual([1]);
    expect(before.stored).toEqual({ trialogSupervisorUpdated: 'Trialog v0.3 · build 311 · PR 310' });
    // A later answer does not reload again.
    before.version(v(b));
    expect(before.reloads).toEqual([1]);

    // The reloaded page shows the note once and forgets it.
    const after = page(before.stored);
    expect(after.msg.textContent).toBe('Updated to Trialog v0.3 · build 311 · PR 310.');
    expect(after.stored).toEqual({});
    expect(page(after.stored).msg.textContent).toBe('');
  });

  it('wears the hub\'s dark look and links back to the hub, as the Roadmap does', () => {
    expect(PAGE).toContain('background:#0f1115');
    expect(PAGE).toContain('color-scheme:dark');
    expect(PAGE).toContain('<header><h1>Google supervisor</h1><span>Seats on this Mac</span><a id="hub" rel="noreferrer" hidden>← Hub</a></header>');
    // The address comes from /status (the supervisor's own config), and only an http(s) one is linked.
    expect(PAGE).toContain("if (typeof s.hub === 'string' && /^https?:\\/\\//.test(s.hub)) { hub.href = s.hub; hub.hidden = false; } else hub.hidden = true;");
    expect(PAGE).not.toMatch(/#fbfaf7|background:#fff/);
  });

  it('offers no Update button on an error or a diverged checkout, and escapes what it shows', () => {
    // The page's own version(), run as written, with stand-ins for what it reads from the page.
    const source = /const FULL = [\s\S]*?\nfunction restarting\(\) \{[\s\S]*?\n\}/.exec(script)?.[0] ?? '';
    const esc = /const esc = .*/.exec(script)?.[0] ?? '';
    const version = new Function('document', `${esc}\nconst hm = () => '10:00';\n${source}\nreturn version;`)({ getElementById: () => ({}) }) as (v: unknown) => string;
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const base = { enabled: true, branch: 'playground', current: { sha: a, subject: 'Fix <b>x</b> & "y"' }, latest: { sha: b, subject: '<img src=x onerror=alert(1)>' }, behind: 2, diverged: false, checkedAt: '2026-12-02T09:00:00.000Z', error: null };
    const behind = version(base);
    expect(behind).toContain('Version: <code>aaaaaaa</code> · Fix &lt;b&gt;x&lt;/b&gt; &amp; &quot;y&quot;');
    expect(behind).toContain('<b>2 newer on playground:</b> &lt;img src=x onerror=alert(1)&gt; <button onclick="update()">Update</button>');
    expect(behind).not.toContain('<img');
    expect(version({ ...base, behind: 0, latest: base.current })).toBe('Version: <code>aaaaaaa</code> · Fix &lt;b&gt;x&lt;/b&gt; &amp; &quot;y&quot; · up to date, checked 10:00 <button onclick="check()">Check now</button>');
    for (const no of [{ ...base, error: 'the fetch <failed>' }, { ...base, diverged: true }, { ...base, enabled: false }, { ...base, latest: { sha: 'x"onclick="y', subject: 's' } }, { ...base, latest: null }]) {
      expect(version(no)).not.toContain('Update</button>');
    }
    // With a name: the name people say first, the subject without its «(#n)», the commit id last.
    const named = { ...base, current: { sha: a, subject: 'Seat supervisor: an Update button (#300)' }, name: 'Trialog v0.3 · build 302 · PR 300', latest: { sha: b, subject: 'Next <thing> (#301)' }, latestName: 'Trialog v0.3 · build 303 · PR <301>' };
    expect(version({ ...named, behind: 0 })).toBe('<b>Trialog v0.3 · build 302 · PR 300</b> · Seat supervisor: an Update button · <code>aaaaaaa</code> · up to date, checked 10:00 <button onclick="check()">Check now</button>');
    expect(version({ ...named, behind: 1 })).toContain('<b>1 newer on playground:</b> Trialog v0.3 · build 303 · PR &lt;301&gt; · Next &lt;thing&gt; <button onclick="update()">Update</button>');
    expect(version({ ...named, name: '<i>x</i>', behind: 0 })).toContain('<b>&lt;i&gt;x&lt;/i&gt;</b>');
    expect(version({ ...base, error: 'the fetch <failed>' })).toContain('update check failed (the fetch &lt;failed&gt;)');
    expect(version({ ...base, diverged: true })).toContain('not on the history of playground: no update offered');
    expect(version({ ...base, enabled: false })).not.toContain('<button');
    expect(version(null)).toBe('Version: unknown');
  });
});

describe('the update runs no git hooks', () => {
  it('the real git runner turns hooks and fsmonitor off in front of every command', async () => {
    const { applyUpdate, NO_HOOKS } = await import('../connectors/supervisor/update.ts');
    expect([...NO_HOOKS]).toEqual(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']);
    const source = readFileSync('connectors/supervisor/update.ts', 'utf8');
    expect(source).toContain('[...NO_HOOKS, ...args]');
    expect(typeof applyUpdate).toBe('function');
  });
});

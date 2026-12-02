import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SupervisorConfig } from '../connectors/supervisor/config.ts';
import { PAGE } from '../connectors/supervisor/page.ts';
import { Supervisor, lastingPageKey } from '../connectors/supervisor/supervisor.ts';

const STANDIN = resolve('tests/fixtures/supervisor-seat-standin.mjs');

function config(dir: string): SupervisorConfig {
  return {
    hubUrl: 'http://127.0.0.1:9',
    checkout: process.cwd(),
    stateDir: dir,
    port: 0,
    agent: 'agy',
    envFile: null,
    shared: { runsPerDay: 5, chfPerRun: 1 },
    quota: { everyMinutes: 15, enabled: false },
    seats: [
      { name: 'google', tokenFile: '/nowhere', model: 'gemini-4-neon-medium', runsPerDay: 10, wake: 'all', rooms: ['main'], consolePort: 4611, hubTools: true },
    ],
  };
}

const mode = (path: string) => statSync(path).mode & 0o777;

describe('the supervisor page: title and address', () => {
  it('is titled «Trialog - Google supervisor» and leaves the key in the address', () => {
    expect(PAGE).toContain('<title>Trialog - Google supervisor</title>');
    expect(PAGE).not.toContain('replaceState');
  });
});

describe('the lasting page key file', () => {
  it('makes a 48-hex key in a mode-600 file, and reads it back', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'page-key-')), 'page.key');
    const key = lastingPageKey(file);
    expect(key).toMatch(/^[0-9a-f]{48}$/);
    expect(readFileSync(file, 'utf8')).toBe(`${key}\n`);
    expect(mode(file)).toBe(0o600);
    expect(lastingPageKey(file)).toBe(key);
  });

  it('replaces a broken, short or empty file, and tightens a loose mode', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'page-key-')), 'page.key');
    for (const broken of ['', 'not a key\n', 'abc123\n', `${'A'.repeat(48)}\n`, `${'a'.repeat(49)}\n`]) {
      writeFileSync(file, broken, { mode: 0o644 });
      const key = lastingPageKey(file);
      expect(key).toMatch(/^[0-9a-f]{48}$/);
      expect(readFileSync(file, 'utf8')).toBe(`${key}\n`);
      expect(mode(file)).toBe(0o600);
    }
    const good = 'ab'.repeat(24);
    writeFileSync(file, `${good}\n`);
    expect(lastingPageKey(file)).toBe(good);
    expect(mode(file)).toBe(0o600);
  });
});

describe('the supervisor page key, served', () => {
  let sup: Supervisor | null = null;
  afterEach(async () => {
    await sup?.stop();
    sup = null;
  });

  const begin = async (dir: string): Promise<Supervisor> => {
    sup = new Supervisor(config(dir), { seatCommand: () => ({ command: process.execPath, args: [STANDIN] }) });
    await sup.start();
    return sup;
  };
  const keyOf = (s: Supervisor) => new URL(s.pageUrl).searchParams.get('k')!;

  it('keeps the page key across a restart with the same stateDir, and a new budget key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-'));
    const first = await begin(dir);
    const key = keyOf(first);
    const budget = readFileSync(join(dir, 'budget.key'), 'utf8');
    expect(readFileSync(join(dir, 'page.key'), 'utf8')).toBe(`${key}\n`);
    expect(mode(join(dir, 'page.key'))).toBe(0o600);
    await first.stop();
    const second = await begin(dir);
    expect(keyOf(second)).toBe(key);
    expect(readFileSync(join(dir, 'page.url'), 'utf8').trim()).toBe(second.pageUrl);
    expect(mode(join(dir, 'page.url'))).toBe(0o600);
    expect(readFileSync(join(dir, 'budget.key'), 'utf8')).not.toBe(budget);
    expect((await fetch(second.pageUrl)).status).toBe(200);
  });

  it('replaces a broken page.key at start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-'));
    writeFileSync(join(dir, 'page.key'), 'broken\n', { mode: 0o644 });
    const s = await begin(dir);
    expect(keyOf(s)).toMatch(/^[0-9a-f]{48}$/);
    expect(readFileSync(join(dir, 'page.key'), 'utf8')).toBe(`${keyOf(s)}\n`);
    expect(mode(join(dir, 'page.key'))).toBe(0o600);
  });

  it('sets the cookie on a keyed GET, and a keyless GET with it redirects to the keyed address', async () => {
    const s = await begin(mkdtempSync(join(tmpdir(), 'supervisor-')));
    const key = keyOf(s);
    const base = `http://127.0.0.1:${s.port}`;
    const page = await fetch(s.pageUrl);
    expect(page.status).toBe(200);
    expect(page.headers.get('set-cookie')).toBe(`sv=${key}; HttpOnly; SameSite=Lax; Path=/`);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await page.text()).toContain('<title>Trialog - Google supervisor</title>');

    const plain = await fetch(`${base}/`, { headers: { Cookie: `other=1; sv=${key}` }, redirect: 'manual' });
    expect(plain.status).toBe(302);
    expect(plain.headers.get('location')).toBe(`/?k=${key}`);
    expect(plain.headers.get('cache-control')).toBe('no-store');
    expect(plain.headers.get('set-cookie')).toBeNull();
    // Followed, it lands on the page.
    const followed = await fetch(`${base}/`, { headers: { Cookie: `sv=${key}` } });
    expect(followed.status).toBe(200);
    expect(followed.url).toBe(s.pageUrl);
  });

  it('answers 403 to a keyless GET with no cookie or a wrong one, and to a wrong key even with the cookie', async () => {
    const s = await begin(mkdtempSync(join(tmpdir(), 'supervisor-')));
    const key = keyOf(s);
    const base = `http://127.0.0.1:${s.port}`;
    const get = (path: string, cookie?: string) => fetch(`${base}${path}`, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' });
    const none = await get('/');
    expect(none.status).toBe(403);
    expect(await none.text()).toBe('Open the address in page.url (it carries the key).');
    expect(none.headers.get('set-cookie')).toBeNull();
    for (const cookie of [`sv=${'0'.repeat(48)}`, 'sv=', `sv=${key}x`, `svx=${key}`, `k=${key}`]) {
      const res = await get('/', cookie);
      expect(res.status).toBe(403);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    expect((await get('/?k=wrong', `sv=${key}`)).status).toBe(403);
  });

  it('never takes the cookie for /status or an action: they need the X-Page-Key header', async () => {
    const s = await begin(mkdtempSync(join(tmpdir(), 'supervisor-')));
    const key = keyOf(s);
    const base = `http://127.0.0.1:${s.port}`;
    const cookie = { Cookie: `sv=${key}` };
    for (const what of ['stop', 'restart', 'cancel']) {
      const res = await fetch(`${base}/seats/google/${what}`, { method: 'POST', headers: cookie });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'needs the X-Page-Key header' });
    }
    expect((await fetch(`${base}/seats/google/stop?k=${key}`, { method: 'POST', headers: cookie })).status).toBe(403);
    expect((await fetch(`${base}/status`, { headers: cookie })).status).toBe(403);
    expect(s.status().seats[0].state).not.toBe('stopped');
    const withHeader = await fetch(`${base}/seats/google/stop`, { method: 'POST', headers: { 'X-Page-Key': key } });
    expect(await withHeader.json()).toEqual({ ok: true });
    expect(s.status().seats[0].state).toBe('stopped');
  });
});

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
    update: { enabled: false, remote: 'origin', branch: 'playground', checkEveryMinutes: 60 },
    seats: [
      { name: 'google', tokenFile: '/nowhere', model: 'gemini-4-neon-medium', runsPerDay: 10, wake: 'all', rooms: ['main'], consolePort: 4611, hubTools: true },
    ],
  };
}

const mode = (path: string) => statSync(path).mode & 0o777;

describe('the supervisor page: title and address', () => {
  it('is titled «Google supervisor · Trialog» and leaves the key in the address', () => {
    expect(PAGE).toContain('<title>Google supervisor · Trialog</title>');
    expect(PAGE).not.toContain('replaceState');
  });

  it('remembers the key in its own storage, only once /status accepted it, and forgets a refused one', () => {
    expect(PAGE).toContain("const STORE = 'trialogSupervisorKey';");
    expect(PAGE).toContain('localStorage.getItem(STORE)');
    expect(PAGE).toContain('localStorage.setItem(STORE, key)');
    expect(PAGE).toContain('localStorage.removeItem(STORE)');
    // ?k= wins over the saved key, and the key is saved after the status check, not before.
    expect(PAGE).toContain('const key = fromUrl || saved;');
    expect(PAGE.indexOf('localStorage.setItem')).toBeGreaterThan(PAGE.indexOf('if (r.status === 403) { needKey('));
    // Every storage call sits in a try (a private window may refuse it).
    for (const line of PAGE.split('\n').filter((l) => l.includes('localStorage.'))) expect(line).toMatch(/try \{ .*localStorage\..*\} catch/);
    expect(PAGE).not.toContain('document.cookie');
  });

  it('offers a field for the address or the key when it has none, and takes only a real key from it', () => {
    expect(PAGE).toContain('<form id="keyform" hidden>');
    // A text field: what was pasted stays visible, and a password manager does not fill it in.
    expect(PAGE).toContain('id="keyin" type="text" autocomplete="off"');
    // Shown when a key is missing or refused, hidden again once /status accepted one.
    expect(PAGE).toContain("document.getElementById('keyform').hidden = false;");
    expect(PAGE).toContain("document.getElementById('keyform').hidden = true;");
    // An old key says so; a failure that is not about the key does not blame the key.
    expect(PAGE).toContain('The key in this address is not the current one');
    expect(PAGE).toContain('The supervisor did not answer as expected');
    // The page's own keyFrom(), run as written.
    const source = /function keyFrom\(text\) \{[\s\S]*?\n\}/.exec(PAGE)?.[0] ?? '';
    const keyFrom = new Function(`${source}; return keyFrom;`)() as (text: string) => string;
    const key = 'ab12'.repeat(12);
    for (const good of [key, `  http://127.0.0.1:4550/?k=${key}\n`, `?k=${key}`, `k=${key}`, `"${key}"`, key.toUpperCase(), `127.0.0.1:4550/?k=${key}`]) {
      expect(keyFrom(good), good).toBe(key);
    }
    for (const bad of ['', 'http://127.0.0.1:4550/', `http://127.0.0.1:4550/?k=${key}0`, key.slice(1), 'a hub token of some length 0123456789', `${key} ${key.replace('a', 'c')}`]) {
      expect(keyFrom(bad), bad).toBe('');
    }
    // The refusal says how much was pasted, so a wrong paste can be told from a damaged one.
    expect(PAGE).toContain("characters pasted). The key is the 48 characters after «?k=»");
    // The key goes into the address only after that check.
    expect(PAGE).toContain("location.assign('/?k=' + k);");
  });

  it('shows the CHF estimate only when there is one', () => {
    expect(PAGE).toContain("(s.chf > 0 ? ' · ≈ CHF ' + s.chf.toFixed(2) : '')");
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

  it('serves the static page with or without the key, and never sets a cookie', async () => {
    const s = await begin(mkdtempSync(join(tmpdir(), 'supervisor-')));
    const key = keyOf(s);
    const base = `http://127.0.0.1:${s.port}`;
    for (const address of [`${base}/`, s.pageUrl, `${base}/?k=wrong`]) {
      const page = await fetch(address, { headers: { Cookie: `sv=${key}` }, redirect: 'manual' });
      expect(page.status).toBe(200);
      expect(page.headers.get('set-cookie')).toBeNull();
      expect(page.headers.get('cache-control')).toBe('no-store');
      expect(page.headers.get('content-security-policy')).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'");
      expect(page.headers.get('x-frame-options')).toBe('DENY');
      expect(page.headers.get('referrer-policy')).toBe('no-referrer');
      const html = await page.text();
      expect(html).toBe(PAGE);
      expect(html).not.toContain(key);
    }
  });

  it('has the hub\'s three dots as its tab icon, served by itself without the key', async () => {
    const s = await begin(mkdtempSync(join(tmpdir(), 'supervisor-')));
    expect(PAGE).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
    const icon = await fetch(`http://127.0.0.1:${s.port}/favicon.svg`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get('content-type')).toBe('image/svg+xml');
    expect(icon.headers.get('set-cookie')).toBeNull();
    const svg = await icon.text();
    expect(svg).toContain('<svg xmlns=');
    expect(svg.match(/<circle /g)?.length).toBe(3);
    expect(svg).not.toContain(keyOf(s));
  });

  it('clears the field after a paste without a key, so a pasted token does not stay on screen', () => {
    expect(PAGE).toContain("document.getElementById('keyin').value = '';");
  });

  it('answers /status and the actions only with the X-Page-Key header, never a cookie or ?k=', async () => {
    const s = await begin(mkdtempSync(join(tmpdir(), 'supervisor-')));
    const key = keyOf(s);
    const base = `http://127.0.0.1:${s.port}`;
    const cookie = { Cookie: `sv=${key}` };
    expect((await fetch(`${base}/status`)).status).toBe(403);
    expect((await fetch(`${base}/status?k=${key}`, { headers: cookie })).status).toBe(403);
    expect((await fetch(`${base}/status`, { headers: { 'X-Page-Key': '0'.repeat(48) } })).status).toBe(403);
    const ok = await fetch(`${base}/status`, { headers: { 'X-Page-Key': key } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('set-cookie')).toBeNull();
    for (const what of ['stop', 'restart', 'cancel']) {
      for (const headers of [{}, cookie]) {
        const res = await fetch(`${base}/seats/google/${what}?k=${key}`, { method: 'POST', headers });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'needs the X-Page-Key header' });
      }
    }
    expect(s.status().seats[0].state).not.toBe('stopped');
    const withHeader = await fetch(`${base}/seats/google/stop`, { method: 'POST', headers: { 'X-Page-Key': key } });
    expect(await withHeader.json()).toEqual({ ok: true });
    expect(s.status().seats[0].state).toBe('stopped');
  });
});

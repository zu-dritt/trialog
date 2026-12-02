import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConsoleServer, consolePage, versionLine, type ConsoleLook } from '../connectors/grok/console.ts';
import { supervisorPage } from '../connectors/grok/daemon.ts';
import { checkoutVersion, loadConfig } from '../connectors/grok/main.ts';
import { BASE_CSS, COLOURS, FAVICON } from '../connectors/look.ts';
import { FAVICON as SUPERVISOR_FAVICON, PAGE as SUPERVISOR_PAGE } from '../connectors/supervisor/page.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const LOOK: ConsoleLook = {
  hub: 'https://hub.example.test/',
  supervisor: 'http://127.0.0.1:4546/',
  version: { sha: SHA, subject: 'Console: the supervisor’s look (#306)', name: 'Trialog v0.3 · build 306 · PR 306' },
};

describe('the console page wears the supervisor’s look', () => {
  it('shares the hub’s dark colours, the tab icon and the «page · hub name» title', () => {
    const html = consolePage(LOOK);
    expect(html).toContain('<title>Console · Trialog</title>');
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
    expect(html).toContain(BASE_CSS);
    expect(html).toContain(`background:${COLOURS.bg}`);
    // The light look is gone.
    expect(html).not.toContain('#f4f7fb');
    // The seat's hub name goes into the heading and the tab title once the state arrives.
    expect(html).toContain("document.title = parsed.me + ' console · Trialog';");
  });

  it('links back to the supervisor and the hub, each only when known', () => {
    const html = consolePage(LOOK);
    expect(html).toContain('<a id="supervisor" href="http://127.0.0.1:4546/" rel="noreferrer">← Supervisor</a>');
    expect(html).toContain('<a id="hub" href="https://hub.example.test/" rel="noreferrer">← Hub</a>');
    const bare = consolePage({});
    expect(bare).not.toContain('← Supervisor');
    expect(bare).not.toContain('← Hub');
    expect(bare).not.toContain('id="ver"');
  });

  it('refuses an address that is not http(s) and escapes the rest', () => {
    const html = consolePage({ hub: 'javascript:alert(1)', supervisor: 'http://127.0.0.1:4546/"><b>x' });
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('"><b>x');
    expect(html).not.toContain('← Hub');
  });

  it('shows the version line as the supervisor does: name first, commit id last', () => {
    expect(versionLine(LOOK.version)).toBe('<b>Trialog v0.3 · build 306 · PR 306</b> · Console: the supervisor’s look · <code>0123456</code>');
    expect(versionLine({ sha: SHA, subject: 'a <b> subject (#5)', name: '' })).toBe('Version: <code>0123456</code> · a &lt;b&gt; subject (#5)');
    expect(versionLine({ sha: 'not-a-sha', subject: 'x', name: 'y' })).toBe('');
    expect(versionLine(null)).toBe('');
    expect(consolePage(LOOK)).toContain('<p class="sub" id="ver"><b>Trialog v0.3');
  });

  it('keeps the check-in box and «Cancel turn»', () => {
    const html = consolePage(LOOK);
    expect(html).toContain('<input id="say" aria-label="Check in"');
    expect(html).toContain('<button type="button" class="stop" id="stop">Cancel turn</button>');
    expect(html).toContain("fetch('/say'");
    expect(html).toContain("fetch('/cancel'");
  });
});

describe('the console server', () => {
  let server: ConsoleServer | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  it('serves the tab icon without the key, and the page and actions only with it', async () => {
    const said: string[] = [];
    let cancels = 0;
    server = new ConsoleServer((text) => said.push(text), () => cancels++, () => ({ me: 'google' }), () => LOOK);
    await server.listen(0);
    const origin = `http://127.0.0.1:${server.port}`;

    const icon = await fetch(`${origin}/favicon.svg`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get('content-type')).toBe('image/svg+xml');
    expect(await icon.text()).toBe(FAVICON);

    expect((await fetch(`${origin}/`)).status).toBe(403);
    const page = await fetch(server.url());
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('← Supervisor');

    const headers = { 'Content-Type': 'application/json', 'X-Console-Key': server.key };
    expect((await fetch(`${origin}/say`, { method: 'POST', body: '{"text":"hi"}' })).status).toBe(403);
    expect((await fetch(`${origin}/say`, { method: 'POST', headers, body: '{"text":"How is it going?"}' })).status).toBe(204);
    expect((await fetch(`${origin}/cancel`, { method: 'POST', headers, body: '{}' })).status).toBe(204);
    expect(said).toEqual(['How is it going?']);
    expect(cancels).toBe(1);
  });
});

describe('where the console links to', () => {
  it('finds the supervisor’s page from the budget address it gave the seat', () => {
    expect(supervisorPage('http://127.0.0.1:4546/budget')).toBe('http://127.0.0.1:4546/');
    expect(supervisorPage(undefined)).toBeNull();
    expect(supervisorPage('https://elsewhere.example.test/budget')).toBeNull();
    expect(supervisorPage('not a url')).toBeNull();
  });

  it('reads the version only when the supervisor names the checkout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-console-'));
    const file = join(dir, 'token');
    writeFileSync(file, 'grok-console-test-token\n');
    const base = { GROK_HUB_URL: 'http://127.0.0.1:9', GROK_HUB_TOKEN_FILE: file };
    expect(loadConfig(base, { cwd: dir, home: dir }).readVersion).toBeUndefined();
    const seat = loadConfig({ ...base, GROK_AGENT_CWD: process.cwd() }, { cwd: dir, home: dir });
    const version = await seat.readVersion!();
    expect(version?.sha).toMatch(/^[0-9a-f]{40}$/);
    // Outside a git checkout there is no version line, and no throw.
    expect(await checkoutVersion(dir)).toBeNull();
  });
});

describe('the supervisor page uses the same look', () => {
  it('starts from the shared rules and serves the same icon', () => {
    expect(SUPERVISOR_PAGE).toContain(BASE_CSS);
    expect(SUPERVISOR_FAVICON).toBe(FAVICON);
  });
});

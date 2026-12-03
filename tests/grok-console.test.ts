import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConsoleServer, FOLLOW_SCRIPT, consolePage, versionLine, type ConsoleLook } from '../connectors/grok/console.ts';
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

describe('the console follows the newest line', () => {
  type Handler = () => void;
  /** A window 600 high over a page that starts 600 high: just enough of a browser for the script. */
  function page() {
    const on: Record<string, Handler[]> = {};
    const listen = (name: string, fn: Handler) => void (on[name] ??= []).push(fn);
    const fire = (name: string) => (on[name] ?? []).forEach((fn) => fn());
    const doc = { documentElement: { scrollHeight: 600 }, hidden: false, addEventListener: listen };
    const win = {
      innerHeight: 600,
      scrollY: 0,
      addEventListener: listen,
      scrollTo(_x: number, y: number) {
        win.scrollY = Math.max(0, Math.min(y, doc.documentElement.scrollHeight - win.innerHeight));
      },
    };
    const button = { hidden: true, addEventListener: listen };
    const follow = new Function('win', 'doc', 'button', `${FOLLOW_SCRIPT}; return follower(win, doc, button);`)(win, doc, button) as {
      added(): void;
      following(): boolean;
    };
    const grow = (by: number) => {
      doc.documentElement.scrollHeight += by;
      follow.added();
    };
    const userScrollsTo = (y: number) => {
      win.scrollY = y;
      fire('scroll');
    };
    const atEnd = () => win.scrollY === doc.documentElement.scrollHeight - win.innerHeight;
    return { win, doc, button, follow, grow, userScrollsTo, atEnd, fire };
  }

  it('stays at the end however much is added at once', () => {
    const p = page();
    p.grow(5000);
    expect(p.atEnd()).toBe(true);
    p.fire('scroll');
    p.grow(40);
    expect(p.atEnd()).toBe(true);
    expect(p.button.hidden).toBe(true);
  });

  it('scrolling up pauses it and shows «Newest»; new lines then leave the view alone', () => {
    const p = page();
    p.grow(5000);
    p.userScrollsTo(1000);
    expect(p.follow.following()).toBe(false);
    expect(p.button.hidden).toBe(false);
    p.grow(300);
    expect(p.win.scrollY).toBe(1000);
  });

  it('a small nudge up, within the slack, keeps following', () => {
    const p = page();
    p.grow(5000);
    p.userScrollsTo(p.win.scrollY - 60);
    expect(p.follow.following()).toBe(true);
    p.grow(100);
    expect(p.atEnd()).toBe(true);
  });

  it('follows again from the button, from scrolling back to the end, and on coming back to the tab', () => {
    for (const back of ['click', 'scroll', 'visibilitychange'] as const) {
      const p = page();
      p.grow(5000);
      p.userScrollsTo(1000);
      if (back === 'scroll') p.userScrollsTo(p.doc.documentElement.scrollHeight - p.win.innerHeight);
      else p.fire(back);
      expect(p.follow.following(), back).toBe(true);
      expect(p.button.hidden, back).toBe(true);
      p.grow(200);
      expect(p.atEnd(), back).toBe(true);
    }
  });

  it('leaving the tab does not move a paused view, and a resize keeps the end in view', () => {
    const p = page();
    p.grow(5000);
    p.userScrollsTo(1000);
    p.doc.hidden = true;
    p.fire('visibilitychange');
    expect(p.follow.following()).toBe(false);
    const q = page();
    q.grow(5000);
    q.win.innerHeight = 400;
    q.fire('resize');
    expect(q.atEnd()).toBe(true);
  });

  it('a page that grows under the view (a reflow) does not pause it: only a move up does', () => {
    const p = page();
    p.grow(5000);
    p.fire('scroll');
    p.doc.documentElement.scrollHeight += 3000;
    p.fire('scroll');
    expect(p.follow.following()).toBe(true);
    expect(p.atEnd()).toBe(true);
    expect(p.button.hidden).toBe(true);
    // Paused, a drag down that stops short of the end stays paused.
    p.userScrollsTo(1000);
    p.userScrollsTo(2000);
    expect(p.follow.following()).toBe(false);
    expect(p.win.scrollY).toBe(2000);
  });

  it('the page carries the script, the button, and follows streamed text too', () => {
    const html = consolePage(LOOK);
    expect(html).toContain(FOLLOW_SCRIPT);
    expect(html).toContain('<button type="button" id="newest" hidden>↓ Newest</button>');
    expect(html).toContain('#newest[hidden]{display:none}');
    // Both ways a line grows: text added to the last line, and a new line.
    expect(html.match(/follow\.added\(\);/g)).toHaveLength(2);
    expect(html).toMatch(/textContent \+= e\.text;\s+follow\.added\(\);/);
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

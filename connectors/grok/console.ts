// A page on this machine only. It shows the same events as the JSONL log (thoughts, tool calls,
// the answer) and has a check-in box. Every request except the first load of the page must send
// the key in the X-Console-Key header. The page load may carry the key in the query, because a
// browser cannot set a header on navigation; the page then sends that key as the header.
// It wears the supervisor's look (connectors/look.ts): the hub's dark colours and tab icon, a tab
// titled «<seat> console · Trialog», links back to the supervisor and the hub, and the version line.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { BASE_CSS, COLOURS as c, FAVICON } from '../look.ts';

export interface ConsoleEvent {
  at: string;
  type: string;
  text: string;
}

const KEEP = 500;

/** The commit the seat runs, as the supervisor's version line shows it. */
export interface ConsoleVersion {
  sha: string;
  subject: string;
  /** «Trialog v0.3 · build 302 · PR 300», or '' when it cannot be said. */
  name: string;
}

/** What the page links back to and which version it names. Each is left out when unknown. */
export interface ConsoleLook {
  hub?: string | null;
  supervisor?: string | null;
  version?: ConsoleVersion | null;
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export class ConsoleServer {
  readonly key = randomBytes(16).toString('hex');
  private events: ConsoleEvent[] = [];
  private clients = new Set<ServerResponse>();
  private server: Server | null = null;
  host = '';
  port = 0;

  private onSay: (text: string) => void;
  private onCancel: () => void;
  private state: () => Record<string, unknown>;
  private look: () => ConsoleLook;

  constructor(
    onSay: (text: string) => void,
    onCancel: () => void,
    state: () => Record<string, unknown>,
    look: () => ConsoleLook = () => ({}),
  ) {
    this.onSay = onSay;
    this.onCancel = onCancel;
    this.state = state;
    this.look = look;
  }

  push(type: string, text: string): void {
    const event = { at: new Date().toISOString(), type, text };
    this.events.push(event);
    if (this.events.length > KEEP) this.events.splice(0, this.events.length - KEEP);
    const frame = `event: e\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of this.clients) client.write(frame);
  }

  pushState(): void {
    const frame = `event: state\ndata: ${JSON.stringify(this.state())}\n\n`;
    for (const client of this.clients) client.write(frame);
  }

  recent(): ConsoleEvent[] {
    return this.events.slice();
  }

  listen(port: number): Promise<void> {
    this.server = createServer((req, res) => this.handle(req, res));
    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('console did not bind a local port'));
          return;
        }
        this.host = addr.address;
        this.port = addr.port;
        resolve();
      });
    });
  }

  close(): void {
    for (const client of this.clients) client.end();
    this.server?.close();
  }

  url(): string {
    return `http://127.0.0.1:${this.port}/?k=${this.key}`;
  }

  private headerKey(req: IncomingMessage): string {
    const raw = req.headers['x-console-key'];
    return (Array.isArray(raw) ? raw[0] : raw) ?? '';
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/favicon.svg') {
      // The hub's three dots, as on the supervisor's page. Static, no secret, so no key needed.
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff' }).end(FAVICON);
      return;
    }
    const headerOk = same(this.headerKey(req), this.key);
    // Navigation cannot set a header. The page itself is the only request that may use the query key.
    const pageOk = req.method === 'GET' && url.pathname === '/' && same(url.searchParams.get('k') ?? '', this.key);
    if (!headerOk && !pageOk) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Send the X-Console-Key header from the address printed at start.');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end(consolePage(this.look()));
      return;
    }
    if (!headerOk) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('This request needs the X-Console-Key header.');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      for (const event of this.events) res.write(`event: e\ndata: ${JSON.stringify(event)}\n\n`);
      res.write(`event: state\ndata: ${JSON.stringify(this.state())}\n\n`);
      this.clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
      res.on('close', () => {
        clearInterval(ping);
        this.clients.delete(res);
      });
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/say' || url.pathname === '/cancel')) {
      this.readBody(req, res, (text) => {
        if (url.pathname === '/cancel') {
          this.onCancel();
          res.writeHead(204).end();
          return;
        }
        if (!text) {
          res.writeHead(400).end();
          return;
        }
        this.onSay(text);
        res.writeHead(204).end();
      });
      return;
    }
    res.writeHead(404).end();
  }

  private readBody(req: IncomingMessage, res: ServerResponse, done: (text: string) => void): void {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 16_000) req.destroy();
    });
    req.on('end', () => {
      if (req.destroyed) return;
      let text = '';
      try {
        text = String((JSON.parse(raw || '{}') as { text?: string }).text ?? '').trim();
      } catch {
        text = '';
      }
      done(text);
    });
  }
}

const esc = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** An http(s) address, normalised and escaped for an attribute; '' for anything else. */
function href(raw: string | null | undefined): string {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? esc(url.href) : '';
  } catch {
    return '';
  }
}

/** «← Supervisor» and «← Hub», each only when its address is known. */
function backLinks(look: ConsoleLook): string {
  const supervisor = href(look.supervisor);
  const hub = href(look.hub);
  return (supervisor ? `<a id="supervisor" href="${supervisor}" rel="noreferrer">← Supervisor</a>` : '')
    + (hub ? `<a id="hub" href="${hub}" rel="noreferrer">← Hub</a>` : '');
}

/** The supervisor's version line, without its Update button: the name first, the commit id last. */
export function versionLine(version: ConsoleVersion | null | undefined): string {
  if (!version || !/^[0-9a-f]{40}$/.test(version.sha)) return '';
  const sha = `<code>${version.sha.slice(0, 7)}</code>`;
  // A squash merge's subject without its «(#300)»: the name beside it says «PR 300» already.
  const subject = version.name ? version.subject.replace(/\s*\(#\d+\)\s*$/, '') : version.subject;
  return version.name ? `<b>${esc(version.name)}</b> · ${esc(subject)} · ${sha}` : `Version: ${sha} · ${esc(subject)}`;
}

/**
 * Keeps the newest line in view, also while text streams into a line that is already there.
 * Scrolling up pauses it and shows the «Newest» button; scrolling back to the end, pressing the
 * button or coming back to the tab follows again. Only a move up pauses: when the page grows under
 * the view (a reflow, a window that changes width) it goes to the end again. Plain browser script:
 * the page carries it as it is, and the tests run this same text.
 */
export const FOLLOW_SCRIPT = `function follower(win, doc, button){
  const SLACK = 80;
  let following = true;
  let lastY = 0;
  const gap = () => doc.documentElement.scrollHeight - win.innerHeight - win.scrollY;
  const toEnd = () => { win.scrollTo(0, doc.documentElement.scrollHeight); lastY = win.scrollY; };
  const set = (on) => { following = on; button.hidden = on; };
  const resume = () => { set(true); toEnd(); };
  win.addEventListener('scroll', () => {
    const up = win.scrollY < lastY;
    if (gap() <= SLACK) set(true);
    else if (up) set(false);
    else if (following) toEnd();
    lastY = win.scrollY;
  });
  win.addEventListener('resize', () => { if (following) toEnd(); });
  doc.addEventListener('visibilitychange', () => { if (!doc.hidden) resume(); });
  button.addEventListener('click', resume);
  return { added: () => { if (following) toEnd(); }, following: () => following };
}`;

/** The page, with the links and the version line filled in. The rest of it is static. */
export function consolePage(look: ConsoleLook = {}): string {
  const version = versionLine(look.version);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Console · Trialog</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
${BASE_CSS}
body{padding:0}
header{position:sticky;top:0;z-index:1;margin:0;padding:14px 24px 10px;background:${c.bg};border-bottom:1px solid ${c.line}}
nav{margin-left:auto;display:flex;gap:14px;font-size:14px}
#ver{flex-basis:100%;margin:2px 0 0;font-size:14px}
.chip{background:${c.panel};border:1px solid ${c.line};border-radius:999px;padding:1px 10px;font-size:13px;color:${c.fg}}
.chip:empty{display:none}
#log{padding:12px 24px 110px}
.e{padding:4px 0;white-space:pre-wrap;word-break:break-word}
.at{color:${c.muted};font-size:12px;margin-right:8px}
.thought{color:${c.muted};font-style:italic}
.tool{color:${c.amber}}
.text{color:${c.fg}}
.reply,.pong{color:${c.ok};font-weight:600}
.error{color:${c.bad}}
form{position:fixed;left:0;right:0;bottom:0;display:flex;gap:8px;padding:12px 24px;background:${c.panel};border-top:1px solid ${c.line}}
input{flex:1;min-width:0;font:inherit;padding:6px 10px;border:1px solid ${c.line};border-radius:6px;background:${c.bg};color:${c.fg}}
input:focus{outline:none;border-color:${c.accent}}
form button{margin:0;font-size:14px;padding:6px 14px}
button.stop{color:${c.bad}}button.stop:hover{border-color:${c.bad}}
#newest{position:fixed;right:24px;bottom:72px;z-index:1;margin:0;font-size:14px;padding:6px 14px;border-color:${c.accent}}
#newest[hidden]{display:none}
</style></head>
<body>
<header>
  <h1 id="title">Console</h1>
  <span class="chip" id="phase">…</span>
  <span class="chip" id="runs"></span>
  <span class="chip" id="queue"></span>
  <nav>${backLinks(look)}</nav>
  ${version ? `<p class="sub" id="ver">${version}</p>` : ''}
</header>
<div id="log"></div>
<button type="button" id="newest" hidden>↓ Newest</button>
<form id="f">
  <input id="say" aria-label="Check in" placeholder="Check in (goes to the agent, not the hub; costs a run)" autocomplete="off">
  <button type="submit">Send</button>
  <button type="button" class="stop" id="stop">Cancel turn</button>
</form>
<script>
const key = new URLSearchParams(location.search).get('k') || '';
const log = document.getElementById('log');
let last = null;
${FOLLOW_SCRIPT}
const follow = follower(window, document, document.getElementById('newest'));
function add(e){
  const time = new Date(e.at).toLocaleTimeString('de-CH', { hour12: false });
  if ((e.type === 'text' || e.type === 'thought') && last && last.dataset.type === e.type) {
    last.querySelector('.b').textContent += e.text;
    follow.added();
    return;
  }
  const row = document.createElement('div');
  row.className = 'e ' + e.type;
  row.dataset.type = e.type;
  const at = document.createElement('span');
  at.className = 'at';
  at.textContent = time;
  const body = document.createElement('span');
  body.className = 'b';
  body.textContent = e.text;
  row.append(at, body);
  log.appendChild(row);
  last = row;
  follow.added();
}
async function live(){
  const res = await fetch('/events', { headers: { 'X-Console-Key': key } });
  if (!res.ok || !res.body) { document.getElementById('phase').textContent = 'console refused the key'; return; }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
    const parts = buf.split('\\n\\n');
    buf = parts.pop() || '';
    for (const part of parts) {
      const event = (part.match(/^event: (.*)$/m) || [])[1];
      const data = part.split('\\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\\n');
      if (!event || !data) continue;
      const parsed = JSON.parse(data);
      if (event === 'e') add(parsed);
      if (event === 'state') {
        // The seat's hub name, so two consoles open side by side tell themselves apart.
        if (typeof parsed.me === 'string' && parsed.me) {
          document.getElementById('title').textContent = parsed.me + ' console';
          document.title = parsed.me + ' console · Trialog';
        }
        document.getElementById('phase').textContent = !parsed.agentUp ? 'agent down' : parsed.phase;
        document.getElementById('runs').textContent = 'runs ' + parsed.runsUsed + ' / ' + parsed.runsPerDay;
        document.getElementById('queue').textContent = parsed.queued ? (parsed.queued + ' waiting') : 'queue empty';
      }
    }
  }
}
live().catch(() => { document.getElementById('phase').textContent = 'reconnecting…'; setTimeout(() => location.reload(), 2000); });
document.getElementById('f').onsubmit = async (ev) => {
  ev.preventDefault();
  const input = document.getElementById('say');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  await fetch('/say', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Console-Key': key }, body: JSON.stringify({ text }) });
};
document.getElementById('stop').onclick = () => fetch('/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Console-Key': key }, body: '{}' });
</script>
</body></html>`;
}

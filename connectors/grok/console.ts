// A page on this machine only. It shows the same events as the JSONL log (thoughts, tool calls,
// the answer) and has a check-in box. Every request except the first load of the page must send
// the key in the X-Console-Key header. The page load may carry the key in the query, because a
// browser cannot set a header on navigation; the page then sends that key as the header.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

export interface ConsoleEvent {
  at: string;
  type: string;
  text: string;
}

const KEEP = 500;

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

  constructor(onSay: (text: string) => void, onCancel: () => void, state: () => Record<string, unknown>) {
    this.onSay = onSay;
    this.onCancel = onCancel;
    this.state = state;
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
    const headerOk = same(this.headerKey(req), this.key);
    // Navigation cannot set a header. The page itself is the only request that may use the query key.
    const pageOk = req.method === 'GET' && url.pathname === '/' && same(url.searchParams.get('k') ?? '', this.key);
    if (!headerOk && !pageOk) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Send the X-Console-Key header from the address printed at start.');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end(PAGE);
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

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Google · Grok connector</title>
<style>
  body{margin:0;font:15px/1.45 ui-sans-serif,system-ui,sans-serif;background:#f4f7fb;color:#14284b}
  header{position:sticky;top:0;display:flex;gap:10px;align-items:center;padding:12px 16px;background:#fff;border-bottom:1px solid #d5dfef}
  h1{font-size:16px;margin:0}
  .chip{background:#e7eef8;border-radius:999px;padding:3px 10px;font-size:13px}
  #log{padding:12px 16px 110px}
  .e{padding:4px 0;white-space:pre-wrap;word-break:break-word}
  .at{color:#6b7c93;font-size:12px;margin-right:8px}
  .thought{color:#5c6b82;font-style:italic}
  .tool{color:#9a5b00}
  .text{color:#14284b}
  .reply,.pong{color:#0b6b3a;font-weight:600}
  .error{color:#9d174d}
  form{position:fixed;left:0;right:0;bottom:0;display:flex;gap:8px;padding:12px 16px;background:#fff;border-top:1px solid #d5dfef}
  input{flex:1;font:inherit;padding:8px 10px;border:1px solid #c5d2e6;border-radius:8px}
  button{font:inherit;padding:8px 14px;border:0;border-radius:8px;background:#1d4e89;color:#fff}
  button.stop{background:#8a3b12}
</style></head>
<body>
<header>
  <h1 id="title">Google · Grok connector</h1>
  <span class="chip" id="phase">…</span>
  <span class="chip" id="runs"></span>
  <span class="chip" id="queue"></span>
</header>
<div id="log"></div>
<form id="f">
  <input id="say" aria-label="Check in" placeholder="Check in (goes to the agent, not the hub; costs a run)" autocomplete="off">
  <button type="submit">Send</button>
  <button type="button" class="stop" id="stop">Cancel turn</button>
</form>
<script>
const key = new URLSearchParams(location.search).get('k') || '';
const log = document.getElementById('log');
let last = null;
function add(e){
  const time = new Date(e.at).toLocaleTimeString('de-CH', { hour12: false });
  if ((e.type === 'text' || e.type === 'thought') && last && last.dataset.type === e.type) {
    last.querySelector('.b').textContent += e.text;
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
  if (innerHeight + scrollY > document.body.scrollHeight - 240) scrollTo(0, document.body.scrollHeight);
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

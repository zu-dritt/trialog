// The console: a page on this Mac (127.0.0.1 only) that shows live what the agent is doing (its
// thoughts, each tool call, its plan, what it writes) and has a box to check in with it directly.
// The page needs the key printed at start, so another website open in the browser can't post to it.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

export interface ConsoleEvent { at: string; type: string; text: string }

const KEEP = 500;

export class ConsoleServer {
  readonly key = randomBytes(16).toString('hex');
  private events: ConsoleEvent[] = [];
  private clients = new Set<ServerResponse>();
  private server: Server | null = null;
  private onSay: (text: string) => void;
  private state: () => Record<string, unknown>;

  constructor(onSay: (text: string) => void, state: () => Record<string, unknown>) {
    this.onSay = onSay;
    this.state = state;
  }

  push(type: string, text: string): void {
    const e = { at: new Date().toISOString(), type, text };
    this.events.push(e);
    if (this.events.length > KEEP) this.events.splice(0, this.events.length - KEEP);
    for (const c of this.clients) c.write(`event: e\ndata: ${JSON.stringify(e)}\n\n`);
  }

  /** Sends the current state (agent up, busy, runs used) to every open page. */
  pushState(): void {
    const data = JSON.stringify(this.state());
    for (const c of this.clients) c.write(`event: state\ndata: ${data}\n\n`);
  }

  listen(port: number): Promise<number> {
    this.server = createServer((req, res) => this.handle(req, res));
    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, '127.0.0.1', () => {
        const addr = this.server!.address();
        resolve(typeof addr === 'object' && addr ? addr.port : port);
      });
    });
  }

  close(): void {
    for (const c of this.clients) c.end();
    this.server?.close();
  }

  private keyOk(given: string | null): boolean {
    if (!given || given.length !== this.key.length) return false;
    return timingSafeEqual(Buffer.from(given), Buffer.from(this.key));
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const key = url.searchParams.get('k') ?? (req.headers['x-console-key'] as string | undefined) ?? null;
    if (!this.keyOk(key)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Open the console with the address the bridge printed at start.');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(PAGE);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      for (const e of this.events) res.write(`event: e\ndata: ${JSON.stringify(e)}\n\n`);
      res.write(`event: state\ndata: ${JSON.stringify(this.state())}\n\n`);
      this.clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
      // On the response: a request's own «close» fires as soon as it has been read.
      res.on('close', () => {
        clearInterval(ping);
        this.clients.delete(res);
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/say') {
      // Only from the page itself: a header a cross-site form can't set.
      if (!this.keyOk((req.headers['x-console-key'] as string | undefined) ?? null)) {
        res.writeHead(403).end();
        return;
      }
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 16_000) req.destroy();
      });
      req.on('end', () => {
        let text = '';
        try {
          text = String((JSON.parse(body || '{}') as { text?: string }).text ?? '').trim();
        } catch {
          /* not JSON: refused below */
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
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Google · Trialog bridge</title>
<style>
body{font:15px/1.45 -apple-system,system-ui,sans-serif;margin:0;background:#0f1115;color:#e6e6e6}
header{position:sticky;top:0;background:#171a21;padding:12px 18px;display:flex;gap:16px;align-items:center;border-bottom:1px solid #2a2f3a}
h1{font-size:17px;margin:0}.dot{width:11px;height:11px;border-radius:50%;background:#777;display:inline-block;margin-right:6px}
.chip{background:#232835;border-radius:999px;padding:3px 10px;font-size:13px}
#log{padding:10px 18px 120px}.e{padding:3px 0;white-space:pre-wrap;word-break:break-word}
.t{color:#7d8590;font-size:12px;margin-right:8px;font-variant-numeric:tabular-nums}
.in{color:#8ab4f8}.thought{color:#8b8b8b;font-style:italic}.tool{color:#f6c177}.text{color:#e6e6e6}.reply{color:#7ee787;font-weight:600}
.error{color:#ff7b72}.info{color:#a5a5a5}.plan{color:#c297ff}.you{color:#ffa657}
form{position:fixed;bottom:0;left:0;right:0;background:#171a21;padding:12px 18px;display:flex;gap:10px;border-top:1px solid #2a2f3a}
input{flex:1;font:inherit;padding:9px 12px;border-radius:8px;border:1px solid #2a2f3a;background:#0f1115;color:inherit}
button{font:inherit;padding:9px 16px;border-radius:8px;border:0;background:#1a73e8;color:#fff}
</style></head><body>
<header><h1><span class="dot" id="dot"></span>Google · Trialog bridge</h1><span class="chip" id="doing">…</span><span class="chip" id="runs"></span><span class="chip" id="agent"></span></header>
<div id="log"></div>
<form id="f"><input id="say" placeholder="Check in with Google (goes straight to it, not to the hub; costs a run)" autocomplete="off"><button>Send</button></form>
<script>
const k=new URLSearchParams(location.search).get('k');const log=document.getElementById('log');let last=null;
function add(e){const time=new Date(e.at).toLocaleTimeString('de-CH');
 if((e.type==='text'||e.type==='thought')&&last&&last.dataset.type===e.type){last.querySelector('.b').textContent+=e.text;}
 else{const d=document.createElement('div');d.className='e '+e.type;d.dataset.type=e.type;d.innerHTML='<span class="t"></span><span class="b"></span>';d.querySelector('.t').textContent=time;d.querySelector('.b').textContent=e.text;log.appendChild(d);last=d;}
 const near=innerHeight+scrollY>document.body.scrollHeight-200;if(near)scrollTo(0,document.body.scrollHeight);}
const es=new EventSource('/events?k='+k);
es.addEventListener('e',m=>add(JSON.parse(m.data)));
es.addEventListener('state',m=>{const s=JSON.parse(m.data);
 document.getElementById('dot').style.background=!s.agentUp?'#ff7b72':s.busy?'#f6c177':'#7ee787';
 document.getElementById('doing').textContent=s.busy?('working · '+s.doing):(s.agentUp?'listening':'agent restarting');
 document.getElementById('runs').textContent='runs today '+s.runsUsed+' / '+s.runsPerDay;
 document.getElementById('agent').textContent=s.queued?(s.queued+' waiting'):'nothing waiting';});
es.onerror=()=>{document.getElementById('dot').style.background='#777';document.getElementById('doing').textContent='bridge not reachable, retrying…';};
document.getElementById('f').onsubmit=async ev=>{ev.preventDefault();const i=document.getElementById('say');const text=i.value.trim();if(!text)return;i.value='';
 await fetch('/say?k='+k,{method:'POST',headers:{'Content-Type':'application/json','X-Console-Key':k},body:JSON.stringify({text})});};
</script></body></html>`;

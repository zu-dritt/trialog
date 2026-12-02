// The seat supervisor: starts every seat in the config as its own connectors/grok process,
// restarts one that exits (1 s, 2 s, 4 s … at most 30 s), keeps each seat's output in its own log,
// and answers the seats' budget question on 127.0.0.1 from one ledger file (hub #2437, #2440).
// It also reads the plan quota the seats share (`<agent> -p /usage`) at start and on a timer.
// It never reads a hub token: each seat reads its own token file.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { retryDelay } from '../grok/decide.ts';
import { baseEnvironment, budgetKeyFile, loadEnvFile, pageKeyFile, seatDir, seatEnvironment, type SeatConfig, type SupervisorConfig } from './config.ts';
import { Ledger, total } from './ledger.ts';
import { PAGE, jobFromEvents, tail, type JobNow } from './page.ts';
import { quotaAdvice, readQuota, type QuotaReading, type QuotaResult } from './quota.ts';

/** A seat that stayed up this long starts its back-off again from 1 s. */
export const HEALTHY_MS = 60_000;
/** Longer than the seat's own 5 s grace for its agy, so the seat can stop agy before it is killed (Google, #2447). */
export const STOP_GRACE_MS = 10_000;

/** How many readings are kept in memory for the pace in the advice line. */
export const QUOTA_HISTORY = 12;

export type SeatState = 'starting' | 'up' | 'restarting' | 'stopped';

export interface SeatStatus {
  name: string;
  model: string;
  state: SeatState;
  pid: number | null;
  restarts: number;
  since: string;
  runsToday: number;
  runsPerDay: number;
  /** The seat's own console, from its start line. It carries that console's key. */
  consoleUrl: string | null;
  job: JobNow;
}

export interface SupervisorOptions {
  /** The program and arguments that run one seat. Default: this Node and the checkout's connectors/grok/main.ts. */
  seatCommand?: (cfg: SupervisorConfig) => { command: string; args: string[] };
  env?: Readonly<Record<string, string | undefined>>;
  clock?: () => Date;
  /** Reads the plan quota. Default: `<agent> -p /usage` in the stateDir, with HOME, PATH, USER, LANG, TMPDIR only. Must not throw. */
  readQuota?: (cfg: SupervisorConfig) => Promise<QuotaResult>;
}

interface Seat {
  cfg: SeatConfig;
  child: ChildProcess | null;
  state: SeatState;
  restarts: number;
  failures: number;
  startedAt: number;
  since: Date;
  consoleUrl: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** Stopped by hand: not restarted until asked. */
  held: boolean;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The shape of a page key: 48 hex characters (24 random bytes). */
const PAGE_KEY = /^[0-9a-f]{48}$/;

/**
 * The page key in `file`, when it holds a valid one; else a new key, written there (atomic, mode 600).
 * It lasts across restarts, so the page's address can be reloaded and bookmarked. Delete the file
 * and restart for a new key.
 */
export function lastingPageKey(file: string): string {
  try {
    const kept = readFileSync(file, 'utf8').trim();
    if (PAGE_KEY.test(kept)) {
      chmodSync(file, 0o600);
      return kept;
    }
  } catch {
    // No file yet, or not readable: a new key below.
  }
  const key = randomBytes(24).toString('hex');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${key}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return key;
}

/** The value of the `sv` cookie in a Cookie header, or ''. */
function pageCookie(header: string | undefined): string {
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === 'sv') return part.slice(at + 1).trim();
  }
  return '';
}

export class Supervisor {
  readonly cfg: SupervisorConfig;
  readonly ledger: Ledger;
  private readonly key = randomBytes(24).toString('hex');
  /**
   * The page's own key, so a seat holding the budget key cannot stop another seat.
   * start() replaces it with the lasting one from <stateDir>/page.key.
   */
  private pageKey = randomBytes(24).toString('hex');
  private readonly seats = new Map<string, Seat>();
  private readonly opts: SupervisorOptions;
  private server: Server | null = null;
  private stopped = false;
  private extraEnv: Record<string, string> = {};
  private quota: QuotaReading | null = null;
  private quotaError: string | null = null;
  private quotaHistory: { at: string; rows: QuotaReading['rows'] }[] = [];
  private quotaRunning: Promise<void> | null = null;
  private quotaTimer: ReturnType<typeof setInterval> | null = null;

  constructor(cfg: SupervisorConfig, opts: SupervisorOptions = {}) {
    this.cfg = cfg;
    this.opts = opts;
    this.ledger = new Ledger(join(cfg.stateDir, 'ledger.json'), cfg.shared.runsPerDay, opts.clock);
    for (const seat of cfg.seats) {
      this.seats.set(seat.name, {
        cfg: seat, child: null, state: 'stopped', restarts: 0, failures: 0, startedAt: 0, since: new Date(), consoleUrl: null, timer: null, held: false,
      });
    }
  }

  /** The address the seats ask (GROK_BUDGET_URL). */
  get budgetUrl(): string {
    return `http://127.0.0.1:${this.port}/budget`;
  }

  /** The page address, with its key (the lasting one, once started). Written to <stateDir>/page.url (mode 600), never logged. */
  get pageUrl(): string {
    return `http://127.0.0.1:${this.port}/?k=${this.pageKey}`;
  }

  get port(): number {
    const address = this.server?.address();
    return address && typeof address === 'object' ? address.port : this.cfg.port;
  }

  async start(): Promise<void> {
    this.extraEnv = loadEnvFile(this.cfg);
    mkdirSync(this.cfg.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(budgetKeyFile(this.cfg), `${this.key}\n`, { mode: 0o600 });
    this.pageKey = lastingPageKey(pageKeyFile(this.cfg));
    this.server = createServer((req, res) => {
      // A throw (a full disk on the ledger) answers 500, so the seat fails closed and this process stays up (Grok, #2446).
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"supervisor error"}');
        else res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.cfg.port, '127.0.0.1', () => resolve());
    });
    writeFileSync(join(this.cfg.stateDir, 'page.url'), `${this.pageUrl}\n`, { mode: 0o600 });
    for (const seat of this.seats.values()) this.launch(seat);
    if (this.cfg.quota.enabled) {
      void this.refreshQuota();
      this.quotaTimer = setInterval(() => void this.refreshQuota(), this.cfg.quota.everyMinutes * 60_000);
      this.quotaTimer.unref();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.quotaTimer) clearInterval(this.quotaTimer);
    this.quotaTimer = null;
    await Promise.all([...this.seats.values()].map((seat) => this.halt(seat)));
    this.server?.closeAllConnections();
    await new Promise((resolve) => (this.server ? this.server.close(resolve) : resolve(undefined)));
  }

  /** Stops one seat and keeps it stopped until restartSeat. */
  async stopSeat(name: string): Promise<boolean> {
    const seat = this.seats.get(name);
    if (!seat) return false;
    seat.held = true;
    await this.halt(seat);
    return true;
  }

  /** Stops one seat (if it runs) and starts it again at once. */
  async restartSeat(name: string): Promise<boolean> {
    const seat = this.seats.get(name);
    if (!seat || this.stopped) return false;
    seat.held = true;
    await this.halt(seat);
    seat.held = false;
    seat.failures = 0;
    this.launch(seat);
    return true;
  }

  /**
   * Reads the quota once, unless a read is running (then it waits for that one). Never rejects.
   * A good reading replaces the last one and goes to <stateDir>/quota.json; a failed one keeps
   * the last good reading and records only the reason.
   */
  refreshQuota(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.quotaRunning ??= this.readQuotaOnce().finally(() => {
      this.quotaRunning = null;
    });
    return this.quotaRunning;
  }

  private async readQuotaOnce(): Promise<void> {
    let result: QuotaResult;
    try {
      result = await (this.opts.readQuota
        ? this.opts.readQuota(this.cfg)
        : readQuota(this.cfg.agent, { cwd: this.cfg.stateDir, env: baseEnvironment(this.opts.env ?? process.env) }));
    } catch {
      result = { ok: false, reason: 'the quota reader failed' };
    }
    if (this.stopped) return;
    if (!result.ok) {
      this.quotaError = String(result.reason).slice(0, 120);
      return;
    }
    const at = (this.opts.clock?.() ?? new Date()).toISOString();
    this.quotaHistory = [...this.quotaHistory, { at, rows: result.rows }].slice(-QUOTA_HISTORY);
    this.quota = { at, rows: result.rows, advice: quotaAdvice(result.rows, this.quotaHistory) };
    this.quotaError = null;
    try {
      const path = join(this.cfg.stateDir, 'quota.json');
      writeFileSync(`${path}.tmp`, JSON.stringify(this.quota), { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    } catch {
      // A full disk must not stop the supervisor; the reading stays in memory.
    }
  }

  status(): { day: string; used: number; cap: number; chf: number; quota: QuotaReading | null; quotaError: string | null; seats: SeatStatus[] } {
    const count = this.ledger.snapshot();
    const used = total(count);
    return {
      day: count.day,
      used,
      cap: this.ledger.cap,
      chf: Math.round(used * this.cfg.shared.chfPerRun * 100) / 100,
      quota: this.quota,
      quotaError: this.quotaError,
      seats: [...this.seats.values()].map((s) => ({
        name: s.cfg.name,
        model: s.cfg.model,
        state: s.state,
        pid: s.child?.pid ?? null,
        restarts: s.restarts,
        since: s.since.toISOString(),
        runsToday: count.used[s.cfg.name] ?? 0,
        runsPerDay: s.cfg.runsPerDay,
        consoleUrl: s.consoleUrl,
        job: jobFromEvents(tail(join(seatDir(this.cfg, s.cfg), 'events.jsonl'))),
      })),
    };
  }

  // ── seats ───────────────────────────────────────────────────────────────────────────────────

  private log(seat: Seat, line: string): void {
    const dir = seatDir(this.cfg, seat.cfg);
    try {
      appendFileSync(join(dir, 'seat.log'), `${new Date().toISOString()} ${line}\n`);
    } catch {
      // A full disk must not stop the seat.
    }
  }

  private launch(seat: Seat): void {
    if (this.stopped || seat.held) return;
    const dir = seatDir(this.cfg, seat.cfg);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { command, args } = this.opts.seatCommand?.(this.cfg) ?? { command: process.execPath, args: [join(this.cfg.checkout, 'connectors/grok/main.ts')] };
    const env = seatEnvironment(this.cfg, seat.cfg, this.opts.env ?? process.env, this.extraEnv);
    env.GROK_BUDGET_URL = this.budgetUrl;
    seat.state = 'starting';
    seat.since = new Date();
    seat.startedAt = Date.now();
    seat.consoleUrl = null;
    this.log(seat, `start ${seat.cfg.name} (${seat.cfg.model})`);
    const child: ChildProcess = spawn(command, args, { cwd: this.cfg.checkout, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    seat.child = child;
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      for (const line of chunk.split('\n').filter(Boolean)) {
        const url = /^Console: (http:\/\/127\.0\.0\.1:\d+\/\?k=[0-9a-f]+)$/.exec(line.trim());
        if (url) seat.consoleUrl = url[1];
        if (/is up\.$/.test(line.trim())) seat.state = 'up';
        this.log(seat, `out ${url ? 'Console: (address kept by the supervisor)' : line}`);
      }
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      for (const line of chunk.split('\n').filter(Boolean)) this.log(seat, `err ${line}`);
    });
    // A program that cannot start emits 'error' and may never emit 'exit': treat either as the end, once (Grok, #2446).
    const ended = (code: number | string | null, signal: NodeJS.Signals | null) => {
      if (seat.child !== child) return;
      seat.child = null;
      this.log(seat, `exit ${code ?? signal}`);
      if (this.stopped || seat.held) {
        seat.state = 'stopped';
        seat.since = new Date();
        return;
      }
      seat.failures = Date.now() - seat.startedAt >= HEALTHY_MS ? 1 : seat.failures + 1;
      seat.restarts += 1;
      seat.state = 'restarting';
      seat.since = new Date();
      seat.timer = setTimeout(() => {
        seat.timer = null;
        this.launch(seat);
      }, retryDelay(seat.failures));
    };
    child.on('error', (e: Error) => {
      this.log(seat, `could not start: ${e.message}`);
      ended('error', null);
    });
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => ended(code, signal));
  }

  private async halt(seat: Seat): Promise<void> {
    if (seat.timer) clearTimeout(seat.timer);
    seat.timer = null;
    const child = seat.child;
    if (!child || child.exitCode !== null) {
      seat.state = 'stopped';
      return;
    }
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(kill);
        resolve();
      });
      child.kill('SIGTERM');
    });
    seat.state = 'stopped';
  }

  // ── budget ──────────────────────────────────────────────────────────────────────────────────

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };
    if (url.pathname !== '/budget') return this.page(req, res, url, json);
    if (req.method !== 'POST') return json(404, { error: 'not found' });
    const key = req.headers['x-budget-key'];
    if (typeof key !== 'string' || !same(key, this.key)) return json(403, { error: 'needs the X-Budget-Key header' });
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 1024) return json(413, { error: 'too large' });
    }
    let seatName = '';
    try {
      seatName = String((JSON.parse(raw) as { seat?: unknown }).seat ?? '');
    } catch {
      return json(400, { error: 'send {"seat": name}' });
    }
    if (!this.seats.has(seatName)) return json(403, { error: 'not a seat of this supervisor' });
    const answer = this.ledger.take(seatName);
    if (answer.ok) return json(200, { ok: true, used: answer.used, cap: answer.cap });
    return json(429, { used: answer.used, cap: answer.cap });
  }

  // ── page ────────────────────────────────────────────────────────────────────────────────────

  private async page(req: IncomingMessage, res: ServerResponse, url: URL, json: (status: number, body: unknown) => void): Promise<void> {
    if (req.method === 'GET' && url.pathname === '/') {
      if (!url.searchParams.has('k') && same(pageCookie(req.headers.cookie), this.pageKey)) {
        // A plain link from another page in the same browser: the cookie only leads to the keyed address.
        res.writeHead(302, { Location: `/?k=${this.pageKey}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end();
        return;
      }
      if (!same(url.searchParams.get('k') ?? '', this.pageKey)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Open the address in page.url (it carries the key).');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        // No Secure: the page is http on 127.0.0.1. The cookie never authorises /status or an action.
        'Set-Cookie': `sv=${this.pageKey}; HttpOnly; SameSite=Lax; Path=/`,
      }).end(PAGE);
      return;
    }
    // Only the header counts here, never the cookie: another site cannot set a header (the CSRF guard).
    const key = req.headers['x-page-key'];
    if (typeof key !== 'string' || !same(key, this.pageKey)) return json(403, { error: 'needs the X-Page-Key header' });
    if (req.method === 'GET' && url.pathname === '/status') return json(200, this.status());
    const action = /^\/seats\/([a-z][a-z0-9-]{0,23})\/(stop|restart|cancel)$/.exec(url.pathname);
    if (req.method !== 'POST' || !action) return json(404, { error: 'not found' });
    const [, name, what] = action;
    if (!this.seats.has(name)) return json(404, { error: 'no such seat' });
    if (what === 'stop') return json(200, { ok: await this.stopSeat(name) });
    if (what === 'restart') return json(200, { ok: await this.restartSeat(name) });
    return json(200, { ok: await this.cancelTurn(name) });
  }

  /** Asks the seat's own console to cancel its turn, with that console's key. */
  async cancelTurn(name: string): Promise<boolean> {
    const consoleUrl = this.seats.get(name)?.consoleUrl;
    if (!consoleUrl) return false;
    const target = new URL(consoleUrl);
    const consoleKey = target.searchParams.get('k') ?? '';
    try {
      const res = await fetch(`http://127.0.0.1:${target.port}/cancel`, { method: 'POST', headers: { 'X-Console-Key': consoleKey }, body: '' });
      return res.ok;
    } catch {
      return false;
    }
  }
}

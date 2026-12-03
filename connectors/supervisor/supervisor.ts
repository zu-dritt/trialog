// The seat supervisor: starts every seat in the config as its own connectors/grok process,
// restarts one that exits (1 s, 2 s, 4 s … at most 30 s), keeps each seat's output in its own log,
// and answers the seats' budget question on 127.0.0.1 from one ledger file (hub #2437, #2440).
// It also reads the plan quota the seats share (`<agent> -p /usage`) at start and on a timer.
// It looks for a newer commit of the upstream branch at start and on a timer, and moves the checkout
// there only on the page's «Update» (update.ts); it then stops the seats and exits, for launchd to start it again.
// It never reads a hub token: each seat reads its own token file.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { retryDelay } from '../grok/decide.ts';
import { baseEnvironment, budgetKeyFile, loadEnvFile, pageKeyFile, seatDir, seatEnvironment, type SeatConfig, type SupervisorConfig } from './config.ts';
import { Ledger, total } from './ledger.ts';
import { FAVICON, PAGE, jobFromEvents, tail, type JobNow } from './page.ts';
import { quotaAdvice, readQuota, type QuotaReading, type QuotaResult } from './quota.ts';
import { applyUpdate, buildName, checkForUpdate, currentVersion, type ApplyResult, type CheckResult, type Commit, type UpdateOptions } from './update.ts';

/** A seat that stayed up this long starts its back-off again from 1 s. */
export const HEALTHY_MS = 60_000;
/** Longer than the seat's own 5 s grace for its agy, so the seat can stop agy before it is killed (Google, #2447). */
export const STOP_GRACE_MS = 10_000;
/**
 * After an accepted update the process ends at the latest this long after it answered, even if
 * stopping the seats hangs: launchd can start the new code only once this process is gone.
 */
export const UPDATE_EXIT_DEADLINE_MS = STOP_GRACE_MS + 5_000;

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

/** The version the checkout is on and what the last look at the upstream branch found. */
export interface VersionStatus {
  /** False when `update.enabled` is off: nothing is fetched and no update is offered. */
  enabled: boolean;
  /** The upstream branch name, for the page's «n newer on <branch>». */
  branch: string;
  /** HEAD of the checkout; null only when git could not say. */
  current: Commit | null;
  /** What people call `current`: «Trialog v0.3 · build 302 · PR 300». '' when unknown. */
  name: string;
  /** The upstream commit of the last good check. */
  latest: Commit | null;
  /** What people call `latest`; '' when unknown. */
  latestName: string;
  behind: number;
  diverged: boolean;
  checkedAt: string | null;
  /** Why the last check failed (a short fixed reason), else null. */
  error: string | null;
}

export interface SupervisorOptions {
  /** The program and arguments that run one seat. Default: this Node and the checkout's connectors/grok/main.ts. */
  seatCommand?: (cfg: SupervisorConfig) => { command: string; args: string[] };
  env?: Readonly<Record<string, string | undefined>>;
  clock?: () => Date;
  /** Reads the plan quota. Default: `<agent> -p /usage` in the stateDir, with HOME, PATH, USER, LANG, TMPDIR only. Must not throw. */
  readQuota?: (cfg: SupervisorConfig) => Promise<QuotaResult>;
  /**
   * Ends the process after an update, so the service manager (launchd's KeepAlive) starts the new code.
   * Default: process.exit. Tests pass their own.
   */
  exit?: (code: number) => void;
  /** How long after an accepted update the process ends at the latest. Default UPDATE_EXIT_DEADLINE_MS. Tests pass a short one. */
  exitDeadlineMs?: number;
  /** Stand-ins for update.ts, for tests. None of them may throw. */
  update?: {
    current?: (checkout: string, opts: UpdateOptions) => ReturnType<typeof currentVersion>;
    name?: (checkout: string, sha: string, opts: UpdateOptions) => Promise<string>;
    check?: (checkout: string, opts: UpdateOptions) => Promise<CheckResult>;
    apply?: (checkout: string, sha: string, opts: UpdateOptions) => Promise<ApplyResult>;
  };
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
  private version: VersionStatus;
  private updateRunning: Promise<void> | null = null;
  private updateTimer: ReturnType<typeof setInterval> | null = null;
  /** True from an accepted /update/apply until the process ends: no second one beside it. */
  private applying = false;

  constructor(cfg: SupervisorConfig, opts: SupervisorOptions = {}) {
    this.cfg = cfg;
    this.opts = opts;
    this.ledger = new Ledger(join(cfg.stateDir, 'ledger.json'), cfg.shared.runsPerDay, opts.clock);
    this.version = { enabled: cfg.update.enabled, branch: cfg.update.branch, current: null, name: '', latest: null, latestName: '', behind: 0, diverged: false, checkedAt: null, error: null };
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
    // The current commit is a local read, shown even with updates off. Fetching happens only when they are on.
    void this.readCurrentVersion().then(() => {
      if (!this.cfg.update.enabled || this.stopped) return;
      void this.checkUpdate();
      this.updateTimer = setInterval(() => void this.checkUpdate(), this.cfg.update.checkEveryMinutes * 60_000);
      this.updateTimer.unref();
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.quotaTimer) clearInterval(this.quotaTimer);
    this.quotaTimer = null;
    if (this.updateTimer) clearInterval(this.updateTimer);
    this.updateTimer = null;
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

  // ── version and update ──────────────────────────────────────────────────────────────────────

  private updateOptions(): UpdateOptions {
    return { remote: this.cfg.update.remote, branch: this.cfg.update.branch, env: this.opts.env ?? process.env };
  }

  private async readCurrentVersion(): Promise<void> {
    try {
      const result = await (this.opts.update?.current ?? currentVersion)(this.cfg.checkout, this.updateOptions());
      if (result.ok) this.version = { ...this.version, current: result.current, name: await this.nameOf(result.current.sha) };
    } catch {
      // Unknown stays unknown.
    }
  }

  /** «Trialog v0.3 · build 302 · PR 300» for a commit of the checkout; '' when it cannot be said. */
  private async nameOf(sha: string): Promise<string> {
    try {
      return String(await (this.opts.update?.name ?? buildName)(this.cfg.checkout, sha, this.updateOptions())).slice(0, 80);
    } catch {
      return '';
    }
  }

  /**
   * Looks for a newer upstream commit once, unless a look (or an update) is running: then it waits
   * for that one. Never rejects. A failed look keeps the last good result and records the reason.
   */
  checkUpdate(): Promise<void> {
    // Not while an update is being applied: the old process must keep reporting the old version until it exits.
    if (this.stopped || this.applying || !this.cfg.update.enabled) return Promise.resolve();
    this.updateRunning ??= this.checkUpdateOnce().finally(() => {
      this.updateRunning = null;
    });
    return this.updateRunning;
  }

  private async checkUpdateOnce(): Promise<void> {
    let result: CheckResult;
    try {
      result = await (this.opts.update?.check ?? checkForUpdate)(this.cfg.checkout, this.updateOptions());
    } catch {
      result = { ok: false, reason: 'the update check failed' };
    }
    const checkedAt = (this.opts.clock?.() ?? new Date()).toISOString();
    if (!result.ok) {
      this.version = { ...this.version, checkedAt, error: String(result.reason).slice(0, 120) };
      return;
    }
    const name = await this.nameOf(result.current.sha);
    const latestName = result.latest.sha === result.current.sha ? name : await this.nameOf(result.latest.sha);
    this.version = { ...this.version, current: result.current, name, latest: result.latest, latestName, behind: result.behind, diverged: result.diverged, checkedAt, error: null };
  }

  /** The first seat that is in the middle of a turn, by its events log; null when none is. */
  private seatMidTurn(): string | null {
    for (const s of this.seats.values()) {
      if (s.state === 'stopped') continue;
      if (jobFromEvents(tail(join(seatDir(this.cfg, s.cfg), 'events.jsonl'))).ids) return s.cfg.name;
    }
    return null;
  }

  /**
   * Moves the checkout to `sha` (update.ts decides whether it may). It waits for a running look
   * first, so git never runs twice in the checkout from here. Never rejects.
   */
  private async applyUpdateOnce(sha: string): Promise<ApplyResult> {
    while (this.updateRunning) await this.updateRunning;
    let done: () => void = () => undefined;
    this.updateRunning = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      return await (this.opts.update?.apply ?? applyUpdate)(this.cfg.checkout, sha, this.updateOptions());
    } catch {
      return { ok: false, reason: 'the update failed' };
    } finally {
      this.updateRunning = null;
      done();
    }
  }

  status(): { hub: string; day: string; used: number; cap: number; chf: number; quota: QuotaReading | null; quotaError: string | null; version: VersionStatus; seats: SeatStatus[] } {
    const count = this.ledger.snapshot();
    const used = total(count);
    return {
      hub: this.cfg.hubUrl,
      day: count.day,
      used,
      cap: this.ledger.cap,
      chf: Math.round(used * this.cfg.shared.chfPerRun * 100) / 100,
      quota: this.quota,
      quotaError: this.quotaError,
      version: this.version,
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
    if (req.method === 'GET' && url.pathname === '/favicon.svg') {
      // The hub's own three dots, so the tab is found at a glance. Static, no secret, no key needed.
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff' }).end(FAVICON);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      // The page itself is static: no secret and no seat data. It is served with or without ?k=, and its
      // script sends the key (from ?k=, else from the page's own storage) as X-Page-Key. No cookie: a
      // cookie is not scoped by port, so every other 127.0.0.1 listener would receive the key (hub #2819, #2821).
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'",
      }).end(PAGE);
      return;
    }
    // Everything below needs the header: another site cannot set it (the CSRF guard), and nothing is readable without the key.
    const key = req.headers['x-page-key'];
    if (typeof key !== 'string' || !same(key, this.pageKey)) return json(403, { error: 'needs the X-Page-Key header' });
    if (req.method === 'GET' && url.pathname === '/status') return json(200, this.status());
    if (url.pathname === '/update/check' || url.pathname === '/update/apply') return this.updatePage(req, res, url, json);
    const action = /^\/seats\/([a-z][a-z0-9-]{0,23})\/(stop|restart|cancel)$/.exec(url.pathname);
    if (req.method !== 'POST' || !action) return json(404, { error: 'not found' });
    const [, name, what] = action;
    if (!this.seats.has(name)) return json(404, { error: 'no such seat' });
    if (what === 'stop') return json(200, { ok: await this.stopSeat(name) });
    if (what === 'restart') return json(200, { ok: await this.restartSeat(name) });
    return json(200, { ok: await this.cancelTurn(name) });
  }

  /** POST /update/check and POST /update/apply {"sha": "<40 hex>", "force"?: true}. The caller has checked the page key. */
  private async updatePage(req: IncomingMessage, res: ServerResponse, url: URL, json: (status: number, body: unknown) => void): Promise<void> {
    if (req.method !== 'POST' || !this.cfg.update.enabled) return json(404, { error: 'not found' });
    if (url.pathname === '/update/check') {
      if (this.applying) return json(409, { ok: false, error: 'an update is running' });
      await this.checkUpdate();
      return json(200, { ok: true, version: this.version });
    }
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 1024) return json(413, { error: 'too large' });
    }
    let body: { sha?: unknown; force?: unknown };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      body = parsed as { sha?: unknown; force?: unknown };
    } catch {
      return json(400, { error: 'send {"sha": "<40 hex characters>"}' });
    }
    const sha = body.sha;
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) return json(400, { error: 'send {"sha": "<40 hex characters>"}' });
    if (this.applying || this.stopped) return json(409, { ok: false, error: 'an update is running' });
    const busy = body.force === true ? null : this.seatMidTurn();
    if (busy) return json(409, { ok: false, error: 'a seat is in the middle of a turn', seat: busy });
    this.applying = true;
    const result = await this.applyUpdateOnce(sha);
    if (!result.ok) {
      this.applying = false;
      // A refusal often means upstream moved on: look again, so the page offers the commit that is the latest now.
      await this.checkUpdate();
      return json(409, { ok: false, error: String(result.reason).slice(0, 120) });
    }
    // The checkout has moved. Answer first, then stop the seats as stop() does and end the process:
    // launchd's KeepAlive starts it again from the new checkout. `applying` stays set until then, and
    // /status keeps naming the old commit: this process still runs the old code, so the page waits for the new one.
    await new Promise<void>((resolve) => {
      // A browser that went away must not leave the supervisor on new files with the old code running.
      const giveUp = setTimeout(resolve, 2_000);
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' }).end(JSON.stringify({ ok: true }), () => {
        clearTimeout(giveUp);
        resolve();
      });
    });
    // Exit exactly once: when the seats are stopped, or at the deadline if a stop hangs. Either way
    // the process ends, so launchd always brings the new code up and never leaves the old one serving.
    let exited = false;
    const exit = (): void => {
      if (exited) return;
      exited = true;
      clearTimeout(deadline);
      (this.opts.exit ?? ((code: number) => process.exit(code)))(0);
    };
    const deadline = setTimeout(exit, this.opts.exitDeadlineMs ?? UPDATE_EXIT_DEADLINE_MS);
    try {
      await this.stop();
    } finally {
      exit();
    }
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

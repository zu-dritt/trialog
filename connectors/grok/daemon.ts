// The connector: one room's stream per room, a free probe answer, and at most one warm agent
// turn at a time. Flight and status follow that turn, so the hub's chip says building only while
// a turn is really running, and resting after it. The chip line expires on its own if this
// process stops refreshing it.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadReplyParents } from '../../lib/hub-permit.ts';
import { ConsoleServer, type ConsoleVersion } from './console.ts';
import {
  Burst,
  FLIGHT_BUILDING,
  STATUS_RESTING,
  agentEnvironment,
  followUpPrompt,
  hubToolName,
  ledgerToday,
  newest,
  pongFor,
  promptFor,
  redact,
  replyOf,
  retryDelay,
  shouldWake,
  silenceNote,
  statusForTurn,
  timeoutNote,
  waitForGap,
  withQuota,
  type HubMessage,
  type Ledger,
  type WakeMode,
} from './decide.ts';
import { HubClient } from './hubclient.ts';
import { Journal } from './journal.ts';
import { BUDGET_RETRY_MS, askBudget, sharedCapNote, type BudgetAnswer } from './budget.ts';
import { reviewDiffNote } from './review-diff.ts';
import { decideUsage, planPauseNote, type UsageOutput } from './usage.ts';
import { STARTED_LINE, SeatStopGate, stoppedLine, type SeatStop } from './seat-stop.ts';
import { AcpWorker, type WorkerEvent } from './worker.ts';

export interface GrokConfig {
  hubUrl: string;
  hubToken: string;
  rooms: string[];
  agentCommand: string;
  agentArgs: string[];
  agentCwd: string;
  runsPerDay: number;
  minGapMs: number;
  quietMs: number;
  maxWaitMs: number;
  turnTimeoutMs: number;
  /** SIGKILL this long after a turn timeout's SIGTERM. */
  stopGraceMs: number;
  /** Abort a room's stream when no bytes have arrived for this long, then reconnect. */
  streamIdleMs: number;
  heartbeatMs: number;
  statusTtlSeconds: number;
  statePath: string;
  logPath: string | null;
  consolePort: number;
  /** Which messages start a run (GROK_WAKE). Absent means `all`. */
  wake?: WakeMode;
  /** The supervisor's shared daily cap (GROK_BUDGET_URL), with its key. Absent: only runsPerDay applies. */
  budget?: { url: string; key: string };
  /** GROK_HUB_TOOLS. false: the agent may call no MCP tool at all (a desk seat). Absent means true. */
  hubTools?: boolean;
  /**
   * Reads `agy -p /usage` before a turn. Absent: no plan check, which is how tests that are not
   * about the quota run. `loadConfig` sets it when the agent command is agy.
   */
  readUsage?: () => Promise<UsageOutput>;
  /**
   * The commit the seat runs, for the console's version line. Absent: no version line, which is
   * how tests run. `loadConfig` sets it when the supervisor names the checkout (GROK_AGENT_CWD).
   */
  readVersion?: () => Promise<ConsoleVersion | null>;
  /**
   * The plan quota for the status line («5 h: 72 % left · week: 90 % left»), or null. Read at every
   * status write; must not throw. `loadConfig` sets it from GROK_QUOTA_FILE (the supervisor's reading).
   */
  readQuota?: () => string | null;
  /** Clock for the plan pause and the daily ledger. Tests pass a fake. Default is the wall clock. */
  now?: () => number;
  /** While the seat is stopped, how often it asks the hub again. Absent: STOP_RECHECK_MS (30 s). */
  seatStopRecheckMs?: number;
}

interface Saved {
  cursors?: Record<string, number>;
  ledger?: Ledger;
  noticeDay?: string;
  /** A plan pause still in the future, and the refresh a note was already posted for. */
  planUntil?: number;
  planNotedUntil?: number;
  planRefreshText?: string;
  /** Received, not yet started. Kept across a restart so a saved cursor does not drop them. */
  queued?: HubMessage[];
  /** A turn that started and did not finish. */
  inflight?: HubMessage[];
  retried?: number[];
}

export class GrokConnector {
  readonly cfg: GrokConfig;
  readonly hub: HubClient;
  readonly console: ConsoleServer;
  private journal: Journal;
  private worker: AcpWorker | null = null;
  private workerGen = 0;
  private me = '';
  private version: ConsoleVersion | null = null;
  private humans = new Set<string>();
  private cursors: Record<string, number> = {};
  private ledger: Ledger = { day: '', used: 0, lastRunAt: 0 };
  private noticeDay = '';
  /** Epoch ms. Turns wait until this time when a plan limit is at 0%. 0 means not paused. */
  private planUntil = 0;
  /** The refresh we already posted one hub note for. A later pause with the same instant stays quiet. */
  private planNotedUntil = 0;
  /** The refresh as `agy` printed it, kept for that one note. */
  private planRefreshText = '';
  /** Messages that already killed the agent once. A second death drops them. */
  private failedOnce = new Set<number>();
  private burst: Burst;
  private later: HubMessage[] = [];
  /** After an unreachable supervisor, no run starts before this time. */
  private budgetRetryAt = 0;
  private sharedCapDay = '';
  private checkIns: string[] = [];
  private mode: 'building' | 'resting' = 'resting';
  private activity = '';
  private busy = false;
  private ticking = false;
  private agentUp = false;
  private stopped = false;
  private dropInflight = false;
  private sawOutput = false;
  /** The first tool this turn refused, so a silence note can name it. */
  private refusedTitle = '';
  /** The hub's send_message tool completed this turn. A granted permission alone does not count. */
  private sentMessage = false;
  /** The hub's newest message id in the batch's rooms when this turn started: only replies after it are this turn's (PR 322). */
  private turnStartId = Number.POSITIVE_INFINITY;
  /** The turn timeout fired this turn, and whether the hub has been told. */
  private timedOut = false;
  private timeoutNoted = false;
  /** Public diffs saved for this turn. The follow-up repeats the paths and does not fetch again. */
  private reviewNote = '';
  private gapLoggedFor = 0;
  /** The hub's stop switch for this seat (seat-stop.ts). While it is set, no run starts. */
  private seat: SeatStopGate;
  private abort = new AbortController();
  private timers: ReturnType<typeof setInterval>[] = [];
  private writer: Promise<void> = Promise.resolve();
  private lastStatusAt = 0;

  constructor(cfg: GrokConfig) {
    this.cfg = cfg;
    this.hub = new HubClient(cfg.hubUrl, cfg.hubToken);
    this.journal = new Journal(cfg.logPath, [cfg.hubToken]);
    this.burst = new Burst(cfg.quietMs, cfg.maxWaitMs);
    this.seat = new SeatStopGate(cfg.seatStopRecheckMs);
    // A 423 is the hub's answer too, so the next ask waits the recheck time from it.
    this.hub.onStopped = (stop) => {
      this.seat.asked(this.now());
      this.applyStop(stop);
    };
    this.console = new ConsoleServer(
      (text) => this.checkIn(text),
      () => this.cancel(),
      () => this.snapshot(),
      () => ({ hub: cfg.hubUrl, supervisor: supervisorPage(cfg.budget?.url), version: this.version }),
    );
  }

  snapshot() {
    const ledger = ledgerToday(this.ledger, new Date());
    return {
      me: this.me,
      runsUsed: ledger.used,
      runsPerDay: this.cfg.runsPerDay,
      busy: this.busy,
      phase: this.agentUp ? this.mode : 'resting',
      agentUp: this.agentUp,
      queued: this.burst.size + this.later.length + this.checkIns.length,
      cursors: { ...this.cursors },
      gapMs: waitForGap(ledger.lastRunAt, this.now(), this.cfg.minGapMs),
      planPauseUntil: this.planUntil > this.now() ? this.planUntil : 0,
      seatStop: this.seat.stop,
    };
  }

  private now(): number {
    return this.cfg.now ? this.cfg.now() : Date.now();
  }

  get consoleUrl(): string {
    return this.console.url();
  }

  get consoleKey(): string {
    return this.console.key;
  }

  /** The address the console socket bound. It is 127.0.0.1. */
  get consoleHost(): string {
    return this.console.host;
  }

  async start(): Promise<void> {
    const saved = this.load();
    ({ me: this.me, humans: this.humans } = await this.hub.participants());
    this.ledger = ledgerToday(saved.ledger, new Date(this.now()));
    this.noticeDay = saved.noticeDay ?? '';
    this.planUntil = typeof saved.planUntil === 'number' && Number.isFinite(saved.planUntil) && saved.planUntil > this.now() ? saved.planUntil : 0;
    this.planNotedUntil = typeof saved.planNotedUntil === 'number' && Number.isFinite(saved.planNotedUntil) ? saved.planNotedUntil : 0;
    this.planRefreshText = typeof saved.planRefreshText === 'string' ? saved.planRefreshText.slice(0, 80) : '';
    for (const id of saved.retried ?? []) this.failedOnce.add(id);
    for (const room of this.cfg.rooms) {
      this.cursors[room] = saved.cursors && room in saved.cursors ? saved.cursors[room] : await this.hub.newestId(room);
    }
    const pending = [...(saved.queued ?? [])];
    // A turn that died with the process is tried once. The id is marked here, and saved below,
    // so a second death on the next launch drops it instead of burning the day's runs.
    for (const m of saved.inflight ?? []) {
      if (this.failedOnce.has(m.id)) {
        this.journal.write({ kind: 'dropped', id: m.id, why: 'stopped the process twice' });
        continue;
      }
      this.failedOnce.add(m.id);
      pending.push(m);
    }
    for (const m of pending) this.burst.push(m, this.now());
    if (pending.length) this.holdBuilding();
    await this.console.listen(this.cfg.consolePort);
    // Read once: a seat restarts after an update, so the line stays true.
    void this.cfg.readVersion?.().then((v) => (this.version = v), () => undefined);
    if (this.console.host !== '127.0.0.1') throw new Error(`console bound ${this.console.host}, expected 127.0.0.1`);
    this.journal.write({ kind: 'up', me: this.me, rooms: this.cursors });
    void this.ensureWorker();
    for (const room of this.cfg.rooms) void this.follow(room);
    this.timers.push(setInterval(() => void this.tick(), 200));
    this.timers.push(setInterval(() => void this.publish(), this.cfg.heartbeatMs));
    this.save();
    await this.publish();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.worker?.stop();
    this.console.close();
    await this.hub.clearStatus().catch(() => {});
    await this.hub.flight('idle').catch(() => {});
  }

  /** A line from the console. It costs a run and is not posted to the hub. */
  checkIn(text: string): void {
    const line = text.trim();
    if (!line) return;
    this.checkIns.push(line);
    this.note('you', line);
  }

  cancel(): void {
    this.dropInflight = true;
    this.worker?.cancel();
    this.note('info', 'cancel');
  }

  // ── hub intake ──────────────────────────────────────────────────────────────────────────────

  private async follow(room: string): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      const since = this.cursors[room] ?? 0;
      const started = Date.now();
      try {
        this.journal.write({ kind: 'stream', room, since });
        await this.hub.stream(room, since, (ms) => this.ingest(room, ms), this.abort.signal, this.cfg.streamIdleMs);
        failures = 0;
        // A hub that closes at once would otherwise spin. A normal 4-minute cut reconnects now.
        if (!this.stopped && Date.now() - started < 1000) await this.sleep(200);
      } catch (e) {
        if (this.stopped || this.abort.signal.aborted) return;
        const message = (e as Error).message;
        if (message.includes('(404)')) {
          this.note('error', `room ${room} is not on the hub; not following it`);
          return;
        }
        failures += 1;
        this.note('error', `stream ${room} failed; again in ${retryDelay(failures) / 1000}s`);
        await this.sleep(retryDelay(failures));
      }
    }
  }

  private async ingest(room: string, incoming: HubMessage[]): Promise<void> {
    const seen = new Set<number>();
    const fresh: HubMessage[] = [];
    for (const m of incoming) {
      if (m.id <= (this.cursors[room] ?? 0) || seen.has(m.id)) continue;
      seen.add(m.id);
      fresh.push(m);
    }
    fresh.sort((a, b) => a.id - b.id);
    if (!fresh.length) return;
    const pongs: Promise<void>[] = [];
    // A stopped seat answers nothing and queues nothing: the hub would refuse the post, and starting
    // the seat again must not replay what came meanwhile (seat-stop.ts). The cursor still moves on.
    const stopped = this.seat.stop !== null;
    const dropped: number[] = [];
    for (const m of fresh) {
      this.journal.write({ kind: 'received', id: m.id, room: m.room || room, sender: m.sender, created_at: m.created_at });
      if (m.sender !== this.me) this.note('in', `#${m.id} ${m.sender}${m.recipient ? ` → ${m.recipient}` : ''}: ${m.text}`);
      const pong = pongFor(m, this.me);
      const wakes = !pong && shouldWake(m, this.me, this.humans, this.cfg.wake ?? 'all');
      if (stopped) {
        if (pong || wakes) dropped.push(m.id);
        continue;
      }
      if (pong) {
        pongs.push(this.sendPong(m, pong));
        continue;
      }
      if (wakes) {
        this.burst.push(m, this.now());
        this.journal.write({ kind: 'queued', id: m.id });
        // Building as soon as it is queued, including a configured gap and the quiet spell.
        // The referee wants that chip from 10 s after the message, not from when the run starts.
        this.holdBuilding();
      }
    }
    this.cursors[room] = fresh[fresh.length - 1].id;
    this.save();
    if (stopped) {
      if (dropped.length) this.journal.write({ kind: 'dropped', ids: dropped, why: 'seat stopped' });
      // No read tick: the hub refuses a stopped seat's writes. The start sends one per room.
      this.console.pushState();
      return;
    }
    const read = this.hub.read(this.cursors[room], room).then((res) => {
      if (res.status >= 400) this.note('error', `read tick failed (${res.status})`);
      else this.journal.write({ kind: 'ack', id: this.cursors[room], room });
    }).catch((e: Error) => this.note('error', `read tick failed: ${e.message}`));
    await Promise.all([read, ...pongs]);
    this.console.pushState();
  }

  private async sendPong(m: HubMessage, pong: string): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await this.hub.postMessage(pong, { to: m.sender, replyTo: m.id, room: m.room || 'main' });
        if (res.status < 400) {
          this.note('pong', `${pong} ↳ #${m.id}`);
          return;
        }
        this.note('error', `pong refused (${res.status})`);
      } catch (e) {
        this.note('error', `pong failed: ${(e as Error).message}`);
      }
    }
  }

  // ── turns ───────────────────────────────────────────────────────────────────────────────────

  private async tick(): Promise<void> {
    if (this.ticking || this.busy || this.stopped) return;
    this.ticking = true;
    try {
      // A stopped seat starts nothing, posts no notes, and asks the hub again now and then.
      if (this.seat.stop) {
        if (this.seat.due(this.now())) await this.seatIsStopped();
        if (this.seat.stop) return;
      }
      const now = this.now();
      const rolled = this.ledger.day;
      this.ledger = ledgerToday(this.ledger, new Date(now));
      if (this.ledger.day !== rolled) this.noticeDay = '';
      if (this.planUntil > 0 && now >= this.planUntil) this.planUntil = 0;
      const paused = this.planUntil > now;
      // While the plan is used up the queue stays put. Nothing here reads agy again, and a note
      // already posted for this refresh is not posted again.
      if (!paused && this.later.length && this.ledger.used < this.cfg.runsPerDay) {
        for (const m of this.later) this.burst.push(m, now);
        this.later = [];
      }
      const gap = waitForGap(this.ledger.lastRunAt, now, this.cfg.minGapMs);
      const due = this.burst.remaining(now) === 0;
      const checkIn = this.checkIns.length > 0;
      if (paused) {
        if (due && this.planNotedUntil !== this.planUntil) await this.notePlan(this.burst.take());
        return;
      }
      if (!due && !checkIn) return;
      if (now < this.budgetRetryAt) return;
      if (gap > 0 || !this.agentUp) {
        if (this.ledger.used < this.cfg.runsPerDay) this.holdBuilding();
        if (gap > 0 && this.gapLoggedFor !== this.ledger.lastRunAt) {
          this.gapLoggedFor = this.ledger.lastRunAt;
          this.journal.write({ kind: 'gap', waitMs: gap, queued: this.burst.size + this.checkIns.length });
        }
        return;
      }
      if (this.ledger.used >= this.cfg.runsPerDay) {
        if (due) await this.outOfRuns(this.burst.take());
        return;
      }
      if (due) await this.runTurn(this.burst.take(), []);
      else await this.runTurn(null, this.checkIns.splice(0));
    } finally {
      this.ticking = false;
    }
  }

  private async runTurn(batch: HubMessage[] | null, checkIns: string[]): Promise<void> {
    this.busy = true;
    this.dropInflight = false;
    this.sawOutput = false;
    this.refusedTitle = '';
    this.sentMessage = false;
    this.timedOut = false;
    this.timeoutNoted = false;
    this.reviewNote = '';
    try {
      this.ledger = ledgerToday(this.ledger, new Date(this.now()));
      if (this.ledger.used >= this.cfg.runsPerDay) {
        if (batch) await this.outOfRuns(batch);
        return;
      }
      // Asked before the plan reading and the shared budget, so a stopped seat spends neither.
      if (await this.seatIsStopped()) {
        if (batch) this.dropStopped(batch);
        else this.checkIns.unshift(...checkIns);
        return;
      }
      if (await this.holdIfPlanPaused(batch, checkIns)) return;
      const budget = await this.askBudget();
      if (!budget.ok) {
        if (batch) await this.budgetRefused(batch, budget);
        else this.checkIns.unshift(...checkIns);
        return;
      }
      this.mode = 'building';
      this.activity = 'thinking';
      this.ledger.used += 1;
      this.ledger.lastRunAt = this.now();
      this.save(batch ?? []);
      const runsLeft = this.cfg.runsPerDay - this.ledger.used;
      const parents = batch ? await loadReplyParents(batch, (id, room) => this.hub.messageById(id, room)) : undefined;
      if (batch) {
        try {
          this.reviewNote = await reviewDiffNote(batch, { cwd: this.cfg.agentCwd, me: this.me });
        } catch {
          this.reviewNote = '\n\nA public diff was not saved: the fetch failed.';
        }
        if (this.reviewNote) this.journal.write({ kind: 'review-diff' });
      }
      const prompt = batch
        ? promptFor(batch, this.me, this.humans, runsLeft, parents) + this.reviewNote
        : [
            'The orchestrator checks in from your console. This is not a hub message.',
            'Answer here. This answer is not posted to the hub.',
            '',
            checkIns.join('\n\n'),
            '',
            'Shell and execute commands are refused here. Use read and search tools.',
            `Runs left today after this one: ${runsLeft}.`,
          ].join('\n');
      this.journal.write({ kind: 'turn', ids: batch?.map((m) => m.id) ?? [], run: this.ledger.used, checkIn: !batch });
      await this.publish();
      this.console.pushState();
      if (batch) this.turnStartId = await this.newestBefore(batch);
      const result = await this.promptOnce(prompt);
      this.journal.write({ kind: 'done', stop: result.stopReason, ids: batch?.map((m) => m.id) ?? [] });
      const reply = batch ? replyOf(result.text) : null;
      const cancelled = this.dropInflight || /cancel/i.test(result.stopReason);
      const empty = !result.text.trim();
      if (batch && reply && (await this.repliedThisTurn(batch))) {
        // A hub tool already answered this batch: send_message, or merge_pr with a review that
        // answers a message of it (PR 321). A second reply would be refused (one reply per message).
        // A review without reply_to is not seen here: GEMINI.md asks for reply_to and NO_REPLY.
        this.note('info', 'the turn already replied in the hub, so its final text is not posted');
      } else if (batch && reply) {
        await this.postReply(batch, reply);
      } else if (batch && empty && this.timedOut) {
        await this.postTimeoutNote(batch);
      } else if (batch && empty && !cancelled && !(await this.posted(batch))) {
        // Stay on building through the follow-up and any note. finally sets resting only after.
        await this.recoverSilence(batch);
      } else if (batch && empty && this.sentMessage) {
        this.note('info', `turn ended (${result.stopReason}) after the agent posted with send_message`);
      } else if (batch && empty) {
        this.note('error', `turn ended (${result.stopReason}) with no text, so nothing was posted`);
      } else if (batch) {
        this.note('info', 'no reply');
      }
    } catch (e) {
      this.note('error', `turn failed: ${(e as Error).message}`);
      if (batch && this.timedOut) await this.postTimeoutNote(batch);
      if (batch && !this.agentUp && !this.dropInflight) {
        const retry: HubMessage[] = [];
        const drop: HubMessage[] = [];
        for (const m of batch) {
          if (this.failedOnce.has(m.id)) drop.push(m);
          else {
            this.failedOnce.add(m.id);
            retry.push(m);
          }
        }
        for (const m of retry) this.burst.push(m, this.now());
        if (drop.length) this.note('error', `dropped ${drop.length} message(s) that stopped the agent twice`);
      }
    } finally {
      const paused = this.planUntil > this.now();
      const more = !paused && (this.burst.size > 0 || this.checkIns.length > 0) && this.ledger.used < this.cfg.runsPerDay;
      this.mode = more ? 'building' : 'resting';
      this.activity = more ? 'queued' : '';
      this.save([]);
      await this.publish();
      this.busy = false;
      this.reviewNote = '';
      this.console.pushState();
    }
  }

  private async promptOnce(text: string): Promise<{ stopReason: string; text: string }> {
    const timer = setTimeout(() => {
      this.dropInflight = true;
      this.timedOut = true;
      this.note('error', 'turn timed out');
      this.worker?.stop();
    }, this.cfg.turnTimeoutMs);
    try {
      return await this.worker!.prompt(text);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One more run in the same session when a turn posted no text. Then a short note if that is silent too. */
  private async recoverSilence(batch: HubMessage[]): Promise<void> {
    this.mode = 'building';
    this.activity = 'writing';
    const secrets = [this.cfg.hubToken];
    this.ledger = ledgerToday(this.ledger, new Date());
    let secondText = '';
    let secondStop = '';
    if (this.ledger.used < this.cfg.runsPerDay && this.agentUp && !this.dropInflight && !(await this.seatIsStopped()) && (await this.askBudget()).ok) {
      this.ledger.used += 1;
      this.ledger.lastRunAt = this.now();
      this.save(batch);
      await this.publish();
      this.journal.write({ kind: 'turn', ids: batch.map((m) => m.id), run: this.ledger.used, followUp: true });
      try {
        const second = await this.promptOnce(followUpPrompt(this.refusedTitle, secrets) + this.reviewNote);
        secondText = second.text;
        secondStop = second.stopReason;
      } catch (e) {
        this.note('error', `follow-up failed: ${(e as Error).message}`);
      }
    }
    const reply = replyOf(secondText);
    const cancelled = this.dropInflight || /cancel/i.test(secondStop);
    if (reply) {
      if (await this.repliedThisTurn(batch)) this.note('info', 'the follow-up already replied in the hub, so its final text is not posted');
      else await this.postReply(batch, reply);
      return;
    }
    if (this.timedOut) {
      await this.postTimeoutNote(batch);
      return;
    }
    if (cancelled || (await this.posted(batch))) return;
    await this.publish();
    await this.postReply(batch, silenceNote(this.refusedTitle, secrets));
  }

  /**
   * Did this turn already post? Yes when send_message completed, or when the hub holds a message of
   * ours that replies to the batch: the agent's own hub tool may carry a title we don't recognise.
   * A failed look at the hub counts as no, so the asker still gets a follow-up.
   */
  private async posted(batch: HubMessage[]): Promise<boolean> {
    if (this.sentMessage) return true;
    try {
      if (await this.hub.repliedTo(this.me, batch)) {
        this.note('info', 'the hub has our reply already; no follow-up');
        return true;
      }
    } catch (e) {
      this.note('error', `could not check the hub for a reply: ${(e as Error).message}`);
    }
    return false;
  }

  /**
   * One short note per turn when the turn timeout stopped the agent. None when the turn already
   * posted: send_message completed before the timeout, or our reply is on the hub.
   */
  private async postTimeoutNote(batch: HubMessage[]): Promise<void> {
    if (this.timeoutNoted) return;
    this.timeoutNoted = true;
    if (await this.posted(batch)) return;
    try {
      await this.postReply(batch, timeoutNote(this.cfg.turnTimeoutMs));
    } catch (e) {
      this.note('error', `could not say the turn timed out: ${(e as Error).message}`);
    }
  }

  /**
   * Did a hub tool answer the batch during this turn? send_message completed, or the hub holds a
   * reply of ours newer than the turn's start: merge_pr with a review posts one (PR 321). A note the
   * connector posted before the turn (plan quota, budget, runs) is older, so it never counts. A
   * failed look, now or at the turn's start, counts as no, so the asker still gets the final text.
   */
  private async repliedThisTurn(batch: HubMessage[]): Promise<boolean> {
    if (this.sentMessage) return true;
    if (!Number.isFinite(this.turnStartId)) return false;
    try {
      return await this.hub.repliedTo(this.me, batch, this.turnStartId);
    } catch (e) {
      this.note('error', `could not check the hub for a reply: ${(e as Error).message}`);
      return false;
    }
  }

  /** The newest message id in the batch's rooms right now, or infinity when the hub can't say. */
  private async newestBefore(batch: HubMessage[]): Promise<number> {
    try {
      let newest = Math.max(...batch.map((m) => m.id));
      for (const room of new Set(batch.map((m) => m.room || 'main'))) newest = Math.max(newest, await this.hub.newestId(room));
      return newest;
    } catch (e) {
      this.note('error', `could not read the hub's newest message: ${(e as Error).message}`);
      return Number.POSITIVE_INFINITY;
    }
  }

  private async postReply(batch: HubMessage[], text: string): Promise<void> {
    const target = newest(batch);
    const res = await this.hub.postMessage(text, { to: target.sender, replyTo: target.id, room: target.room });
    if (res.status >= 400) this.note('error', `reply refused (${res.status})`);
    else this.note('reply', `↳ #${target.id}: ${text}`);
  }

  /** Flight `working` / building while a wake is waiting. `waiting` would make the hub's chip say waiting, which the referee does not count as busy. */
  private holdBuilding(): void {
    if (this.busy) return;
    if (this.planUntil > this.now()) return;
    if (ledgerToday(this.ledger, new Date(this.now())).used >= this.cfg.runsPerDay) return;
    this.mode = 'building';
    this.activity = 'queued';
    void this.publish();
  }

  /**
   * True when the plan reading says to wait. A reading we cannot parse, or a command that fails,
   * returns false: the turn goes ahead, and an error from that turn is handled as any other failure.
   * While a pause is already in force this does not run agy again.
   */
  private async planIsPaused(): Promise<boolean> {
    if (this.planUntil > this.now()) return true;
    if (!this.cfg.readUsage) return false;
    let output: UsageOutput;
    try {
      output = await this.cfg.readUsage();
    } catch {
      this.journal.write({ kind: 'usage', parsed: false });
      return false;
    }
    const decision = decideUsage(output?.stdout, output?.code ?? null, this.now());
    if (!decision.parsed || !decision.pause) {
      this.journal.write({ kind: 'usage', parsed: decision.parsed });
      return false;
    }
    this.journal.write({ kind: 'usage', parsed: true, until: decision.pause.until });
    this.planUntil = decision.pause.until;
    this.planRefreshText = decision.pause.refreshText;
    return true;
  }

  /** The run does not start. The messages stay queued. The asker hears once for this refresh. */
  private async holdIfPlanPaused(batch: HubMessage[] | null, checkIns: string[]): Promise<boolean> {
    if (!(await this.planIsPaused())) return false;
    if (batch) await this.notePlan(batch);
    else {
      this.checkIns.unshift(...checkIns);
      this.save([]);
    }
    return true;
  }

  private async notePlan(batch: HubMessage[]): Promise<void> {
    this.later.push(...batch);
    const already = this.planNotedUntil === this.planUntil;
    if (!already) this.planNotedUntil = this.planUntil;
    this.save([]);
    if (already || !this.planRefreshText) return;
    const text = planPauseNote(this.planRefreshText);
    this.note('error', `plan quota used up until ${this.planRefreshText}`);
    const last = newest(batch);
    await this.hub.postMessage(text, { to: last.sender, replyTo: last.id, room: last.room })
      .catch((e: Error) => this.note('error', `could not say the plan quota is used up: ${e.message}`));
  }

  /** One run from the supervisor's shared cap. Without GROK_BUDGET_URL, always yes. */
  private async askBudget(): Promise<BudgetAnswer> {
    if (!this.cfg.budget) return { ok: true };
    const answer = await askBudget(this.cfg.budget.url, this.cfg.budget.key, this.me);
    if (!answer.ok) this.journal.write({ kind: 'budget', reason: answer.reason });
    return answer;
  }

  /** The run did not start. The messages stay queued; the asker hears once a day when the shared cap is reached. */
  private async budgetRefused(batch: HubMessage[], answer: Exclude<BudgetAnswer, { ok: true }>): Promise<void> {
    this.later.push(...batch);
    this.save([]);
    if (answer.reason === 'unreachable') {
      this.budgetRetryAt = this.now() + BUDGET_RETRY_MS;
      this.note('error', 'the seat supervisor did not answer; the run waits');
      return;
    }
    this.budgetRetryAt = this.now() + BUDGET_RETRY_MS;
    if (this.sharedCapDay === this.ledger.day) return;
    this.sharedCapDay = this.ledger.day;
    this.note('error', `shared cap reached: ${answer.used}/${answer.cap} runs today`);
    const last = newest(batch);
    await this.hub.postMessage(sharedCapNote(answer.cap), { to: last.sender, replyTo: last.id, room: last.room })
      .catch((e: Error) => this.note('error', `could not say the shared cap is reached: ${e.message}`));
  }

  private async outOfRuns(batch: HubMessage[]): Promise<void> {
    this.later.push(...batch);
    this.save([]);
    if (this.noticeDay === this.ledger.day) return;
    this.noticeDay = this.ledger.day;
    this.save([]);
    this.note('error', `all ${this.cfg.runsPerDay} runs used today`);
    const last = batch.length ? newest(batch) : undefined;
    await this.hub.postMessage(
      `I've used all ${this.cfg.runsPerDay} runs for today, so I'll answer after midnight. The message is read and kept.`,
      { to: last?.sender, replyTo: last?.id, room: last?.room },
    ).catch((e: Error) => this.note('error', `could not say the runs are used: ${e.message}`));
  }

  // ── seat stop ───────────────────────────────────────────────────────────────────────────────

  /**
   * Asks the hub whether this seat is stopped (GET /api/seats/stops) and returns the answer. When the
   * hub can't say, the last known state holds: a stopped seat stays stopped, a running one runs.
   */
  private async seatIsStopped(): Promise<boolean> {
    try {
      const answer = await this.hub.ownStop();
      if (answer.known) this.applyStop(answer.stop);
      else this.journal.write({ kind: 'seat-stop', known: false, status: answer.status });
    } catch (e) {
      this.journal.write({ kind: 'seat-stop', known: false, error: (e as Error).message });
    }
    this.seat.asked(this.now());
    return this.seat.stop !== null;
  }

  /** What the hub said about this seat's stop. One log line per change, not per message. */
  private applyStop(stop: SeatStop | null): void {
    const change = this.seat.set(stop);
    if (change === 'stopped') {
      this.note('info', stoppedLine(stop!));
      // As the hub does with a stopped seat's webhook wake-ups: what waits is dropped, not kept.
      const waiting = [...this.later, ...this.burst.take()];
      this.later = [];
      this.dropStopped(waiting);
      this.mode = 'resting';
      this.activity = '';
      this.console.pushState();
    } else if (change === 'started') {
      this.note('info', STARTED_LINE);
      void this.catchUpReads();
      void this.publish();
      this.console.pushState();
    }
  }

  private dropStopped(batch: HubMessage[]): void {
    if (!batch.length) return;
    this.journal.write({ kind: 'dropped', ids: batch.map((m) => m.id), why: 'seat stopped' });
    this.save([]);
  }

  /** After a start: the read tick per room that the stop held back. */
  private async catchUpReads(): Promise<void> {
    for (const room of this.cfg.rooms) {
      const upTo = this.cursors[room] ?? 0;
      if (upTo < 1) continue;
      await this.hub.read(upTo, room).catch((e: Error) => this.note('error', `read tick failed: ${e.message}`));
    }
  }

  // ── status ──────────────────────────────────────────────────────────────────────────────────

  /** Writes the current mode to the hub. Calls are queued so a late "building" cannot land after "resting". */
  private publish(): Promise<void> {
    const job = this.writer.then(() => this.writeMode());
    this.writer = job.catch(() => {});
    return job;
  }

  private async writeMode(): Promise<void> {
    // A stopped seat's writes are refused (423); the status line expires on its own.
    if (this.stopped || this.seat.stop) return;
    const building = this.mode === 'building';
    const up = this.agentUp;
    try {
      if (building) {
        await this.hub.flight('working', FLIGHT_BUILDING);
        if (this.mode !== 'building' || this.stopped) return;
        await this.hub.status(withQuota(statusForTurn(this.activity), this.quotaText()), this.cfg.statusTtlSeconds);
        return;
      }
      await this.hub.flight('idle');
      if (this.mode !== 'resting' || this.stopped) return;
      await this.hub.status(withQuota(up ? STATUS_RESTING : 'agent down', this.quotaText()), this.cfg.statusTtlSeconds);
    } catch (e) {
      this.note('error', `status failed: ${(e as Error).message}`);
    }
  }

  private quotaText(): string | null {
    try {
      return this.cfg.readQuota?.() ?? null;
    } catch {
      return null;
    }
  }

  private onWorkerEvent(event: WorkerEvent): void {
    if (!this.sawOutput && (event.kind === 'thought' || event.kind === 'tool' || event.kind === 'text')) {
      this.sawOutput = true;
      this.journal.write({ kind: 'first-output', via: event.kind });
    }
    if (event.kind === 'thought') {
      this.activity = 'thinking';
      if (event.text) this.note('thought', event.text);
    } else if (event.kind === 'tool') {
      this.activity = event.title || 'a tool';
      this.note('tool', `${event.status ? `[${event.status}] ` : ''}${event.title}`);
    } else if (event.kind === 'text') {
      this.activity = 'writing';
      if (event.text) this.note('text', event.text);
    } else if (event.kind === 'plan') {
      this.note('plan', event.text);
    } else if (event.kind === 'permission') {
      this.note('tool', `permission for «${event.title}»: ${event.outcome}`);
      if (!event.allowed && event.title && !this.refusedTitle) this.refusedTitle = event.title;
    }
    // Only a completed call posted. A grant, a pending or a failed call did not (hub #1905).
    if (event.kind === 'tool' && event.status === 'completed' && hubToolName(event.title) === 'send_message') {
      this.sentMessage = true;
    }
    if (this.mode === 'building' && Date.now() - this.lastStatusAt > 3000) {
      this.lastStatusAt = Date.now();
      void this.publish();
    }
    this.console.pushState();
  }

  // ── worker ──────────────────────────────────────────────────────────────────────────────────

  private async ensureWorker(): Promise<void> {
    const gen = ++this.workerGen;
    let failures = 0;
    while (!this.stopped && gen === this.workerGen) {
      const worker = new AcpWorker({
        command: this.cfg.agentCommand,
        args: this.cfg.agentArgs,
        cwd: this.cfg.agentCwd,
        env: agentEnvironment(process.env, this.cfg.hubToken),
        killAfterMs: this.cfg.stopGraceMs,
        hubTools: this.cfg.hubTools ?? true,
        onEvent: (event) => this.onWorkerEvent(event),
        onStderr: (line) => this.journal.write({ kind: 'agent', text: line }),
        onExit: () => {
          const wasUp = this.agentUp;
          this.agentUp = false;
          this.console.pushState();
          if (this.stopped || this.worker !== worker || !wasUp) return;
          this.note('error', 'agent exited; restarting');
          void this.ensureWorker();
        },
      });
      this.worker = worker;
      try {
        await worker.start();
        if (this.stopped || gen !== this.workerGen) {
          worker.stop();
          return;
        }
        this.agentUp = true;
        failures = 0;
        this.journal.write({ kind: 'agent-ready' });
        if (this.mode === 'resting') await this.publish();
        this.console.pushState();
        return;
      } catch (e) {
        worker.stop();
        if (this.stopped || gen !== this.workerGen) return;
        failures += 1;
        this.note('error', `agent start failed; again in ${retryDelay(failures) / 1000}s`);
        await this.sleep(retryDelay(failures));
      }
    }
  }

  // ── state ───────────────────────────────────────────────────────────────────────────────────

  private load(): Saved {
    try {
      const parsed = JSON.parse(readFileSync(this.cfg.statePath, 'utf8')) as Saved;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private save(inflight: HubMessage[] = []): void {
    const body: Saved = {
      cursors: this.cursors,
      ledger: this.ledger,
      noticeDay: this.noticeDay,
      planUntil: this.planUntil,
      planNotedUntil: this.planNotedUntil,
      planRefreshText: this.planRefreshText,
      queued: [...this.later, ...this.burst.peek()],
      inflight,
      retried: [...this.failedOnce].slice(-200),
    };
    try {
      mkdirSync(dirname(this.cfg.statePath), { recursive: true });
      const tmp = `${this.cfg.statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(body));
      renameSync(tmp, this.cfg.statePath);
    } catch (e) {
      this.journal.write({ kind: 'error', where: 'state', message: (e as Error).message });
    }
  }

  private note(type: string, text: string): void {
    const safe = redact(text, [this.cfg.hubToken]);
    this.console.push(type, safe);
    this.journal.write({ kind: type, text: safe });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.abort.signal.aborted) {
        resolve();
        return;
      }
      let timer: ReturnType<typeof setTimeout>;
      const finish = () => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener('abort', finish);
        resolve();
      };
      timer = setTimeout(finish, ms);
      this.abort.signal.addEventListener('abort', finish);
    });
  }
}

/**
 * The supervisor's page, from the budget address it gave the seat (http://127.0.0.1:<port>/budget).
 * The page there finds its key in its own storage, so a plain link opens it. Null without a supervisor.
 */
export function supervisorPage(budgetUrl: string | undefined): string | null {
  if (!budgetUrl) return null;
  try {
    const url = new URL(budgetUrl);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' ? `${url.origin}/` : null;
  } catch {
    return null;
  }
}

// The bridge: hub stream in → batch → one warm agent turn → reply out, with the flight and status
// set from what really happens. See bridge/README.md.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadReplyParents } from '../lib/hub-permit.ts';
import { AcpAgent, agentEnv, type AgentEvent } from './acp.ts';
import { ConsoleServer } from './console.ts';
import { Batch, backoffMs, budgetFor, emptyRetryPrompt, flightText, safeTitle, silentNote, probeReply, promptFor, replyOf, statusLine, wakes, type HubMessage, type RunBudget } from './core.ts';
import { Hub } from './hub.ts';
import { reportError } from './sentry.ts';

export interface BridgeConfig {
  hubUrl: string;
  hubToken: string;
  /** The rooms it follows, one live stream each. */
  rooms: string[];
  agentCommand: string;
  agentArgs: string[];
  agentCwd: string;
  runsPerDay: number;
  quietMs: number;
  maxWaitMs: number;
  turnTimeoutMs: number;
  heartbeatMs: number;
  statePath: string;
  logPath: string | null;
  consolePort: number;
  sentryDsn: string | null;
}

/** `since` was one number while the bridge followed only main; it reads as main's position. */
interface SavedState { since?: number | Record<string, number>; budget?: RunBudget }

const STATUS_TTL_S = 60;

export class Bridge {
  readonly cfg: BridgeConfig;
  readonly hub: Hub;
  readonly console: ConsoleServer;
  private agent: AcpAgent | null = null;
  private agentUp = false;
  private agentFailures = 0;
  private me = '';
  private humans = new Set<string>();
  /** The last message id seen in each room. */
  private since: Record<string, number> = {};
  private budget: RunBudget = { day: '', used: 0 };
  private batch: Batch;
  private checkIns: string[] = [];
  private busy = false;
  private doing = '';
  /** Tools the agent was refused in the current turn, for the note when it stays silent. */
  private refused: string[] = [];
  /** Whether the agent posted with send_message itself in the current turn (then the bridge adds nothing). */
  private sentItself = false;
  private stopped = false;
  private abort = new AbortController();
  private timers: ReturnType<typeof setInterval>[] = [];
  private noticeDay = '';
  private retried = new Set<number>();
  private seenKinds = new Set<string>();
  consoleUrl = '';

  constructor(cfg: BridgeConfig) {
    this.cfg = cfg;
    this.hub = new Hub(cfg.hubUrl, cfg.hubToken);
    this.batch = new Batch(cfg.quietMs, cfg.maxWaitMs);
    this.console = new ConsoleServer((text) => this.checkIn(text), () => this.snapshot());
  }

  snapshot() {
    return { agentUp: this.agentUp, busy: this.busy, doing: this.doing, runsUsed: budgetFor(this.budget, new Date()).used, runsPerDay: this.cfg.runsPerDay, queued: this.batch.size + this.checkIns.length, since: this.since, me: this.me };
  }

  async start(): Promise<void> {
    const saved = this.load();
    ({ me: this.me, humans: this.humans } = await this.hub.participants());
    this.budget = budgetFor(saved.budget, new Date());
    const old = typeof saved.since === 'number' ? { main: saved.since } : saved.since ?? {};
    for (const room of this.cfg.rooms) this.since[room] = old[room] ?? (await this.hub.newestId(room));
    const port = await this.console.listen(this.cfg.consolePort);
    this.consoleUrl = `http://127.0.0.1:${port}/?k=${this.console.key}`;
    this.log('info', `bridge up as ${this.me}, following ${this.cfg.rooms.map((r) => `${r} from #${this.since[r]}`).join(', ')}`);
    await this.startAgent();
    for (const room of this.cfg.rooms) void this.follow(room);
    this.timers.push(setInterval(() => void this.tick(), 250));
    this.timers.push(setInterval(() => void this.heartbeat(), this.cfg.heartbeatMs));
    await this.idle();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    for (const t of this.timers) clearInterval(t);
    this.agent?.stop();
    this.console.close();
    await this.hub.status('offline', 30).catch(() => {});
    await this.hub.flight('idle').catch(() => {});
  }

  /** A message from the console: goes to the agent directly, not through the hub. */
  checkIn(text: string): void {
    this.checkIns.push(text);
    this.log('you', text);
  }

  // ── the hub ─────────────────────────────────────────────────────────────────────────────────

  /** Follows the live stream for ever: reconnects after the server's 4-minute cut or a failure. */
  private async follow(room: string): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      try {
        await this.hub.stream(room, this.since[room], (ms) => this.onMessages(room, ms), this.abort.signal);
        failures = 0;
      } catch (e) {
        if (this.stopped) return;
        failures += 1;
        this.log('error', `stream ${room}: ${(e as Error).message}; again in ${backoffMs(failures) / 1000} s`);
        if (failures === 3) reportError(this.cfg.sentryDsn, e as Error, { where: 'stream' });
        await sleep(backoffMs(failures));
      }
    }
  }

  private async onMessages(room: string, ms: HubMessage[]): Promise<void> {
    const fresh = ms.filter((m) => m.id > this.since[room]).sort((a, b) => a.id - b.id);
    if (!fresh.length) return;
    for (const m of fresh) {
      if (m.sender !== this.me) this.log('in', `#${m.id}${room === 'main' ? '' : ` [${room}]`} ${m.sender}${m.recipient ? ` → ${m.recipient}` : ''}: ${m.text}`);
      const pong = probeReply(m, this.me);
      if (pong) void this.hub.send(pong, { to: m.sender, replyTo: m.id, room: m.room }).then(() => this.log('reply', `${pong} (no run)`), (e) => this.log('error', `pong: ${(e as Error).message}`));
      else if (wakes(m, this.me, this.humans)) this.batch.add(m, Date.now());
    }
    this.since[room] = fresh[fresh.length - 1].id;
    this.save();
    // The «read» tick: proof of delivery, measurable from the hub, and it costs no run.
    await this.hub.read(this.since[room]).catch((e) => this.log('error', `read: ${(e as Error).message}`));
    this.console.pushState();
  }

  private async heartbeat(): Promise<void> {
    if (this.stopped) return;
    const text = !this.agentUp ? 'agent restarting' : this.busy ? statusLine(this.doing) : 'listening';
    await this.hub.status(text, STATUS_TTL_S).catch((e) => this.log('error', `status: ${(e as Error).message}`));
  }

  private async idle(): Promise<void> {
    this.doing = '';
    await this.hub.flight('idle').catch(() => {});
    await this.heartbeat();
    this.console.pushState();
  }

  // ── the agent ───────────────────────────────────────────────────────────────────────────────

  private async startAgent(): Promise<void> {
    while (!this.stopped) {
      const agent = new AcpAgent({
        command: this.cfg.agentCommand,
        args: this.cfg.agentArgs,
        cwd: this.cfg.agentCwd,
        env: agentEnv(process.env, this.cfg.hubToken),
        onEvent: (e) => this.onAgentEvent(e),
        onStderr: (line) => this.writeLog(`agent: ${line}`),
        onExit: (code) => {
          if (this.agent !== agent) return;
          this.agentUp = false;
          this.log('error', `agent exited (${code}); restarting`);
          this.console.pushState();
          if (!this.stopped) void sleep(backoffMs(++this.agentFailures)).then(() => this.startAgent());
        },
      });
      this.agent = agent;
      try {
        await agent.start();
        this.agentUp = true;
        this.agentFailures = 0;
        this.log('info', `agent ready: ${this.cfg.agentCommand} ${this.cfg.agentArgs.join(' ')}`);
        this.console.pushState();
        return;
      } catch (e) {
        agent.stop();
        this.agentFailures += 1;
        this.log('error', `agent start: ${(e as Error).message}; again in ${backoffMs(this.agentFailures) / 1000} s`);
        if (this.agentFailures === 3) reportError(this.cfg.sentryDsn, e as Error, { where: 'agent start' });
        await sleep(backoffMs(this.agentFailures));
      }
    }
  }

  private lastStatusAt = 0;

  private onAgentEvent(e: AgentEvent): void {
    switch (e.kind) {
      case 'text':
      case 'thought':
        if (e.text) this.console.push(e.kind, e.text);
        if (e.kind === 'thought') this.doing = 'thinking';
        else this.doing = 'writing';
        break;
      case 'tool':
        if (e.title) this.doing = e.title;
        if (/\bsend_message\b/.test(e.title)) this.sentItself = true;
        this.console.push('tool', `${e.status ? `[${e.status}] ` : ''}${e.title}`);
        break;
      case 'plan':
        this.console.push('plan', e.steps.map((s) => `${s.status === 'completed' ? '✓' : s.status === 'in_progress' ? '▶' : '·'} ${s.content}`).join('\n'));
        break;
      case 'permission':
        this.console.push('tool', `permission for «${e.title}»: ${e.outcome}`);
        if (!e.allowed && e.title) this.refused.push(safeTitle(e.title, this.cfg.hubToken));
        break;
      default:
        // An update we don't know yet: logged once per kind, so a new agent shows what it sends.
        if (!this.seenKinds.has(e.type)) {
          this.seenKinds.add(e.type);
          this.log('info', `agent sent an update of a kind the bridge doesn't show: «${e.type}»`);
        }
        return;
    }
    // What it is doing goes to the hub's status line too, at most every 3 s.
    if (Date.now() - this.lastStatusAt > 3000) {
      this.lastStatusAt = Date.now();
      void this.heartbeat();
      this.console.pushState();
    }
  }

  private async tick(): Promise<void> {
    if (this.busy || !this.agentUp || this.stopped) return;
    if (this.checkIns.length) return this.turn(null, this.checkIns.splice(0));
    if (this.batch.readyIn(Date.now()) === 0) return this.turn(this.batch.take(), []);
  }

  private async turn(batch: HubMessage[] | null, checkIns: string[]): Promise<void> {
    this.busy = true;
    try {
      this.budget = budgetFor(this.budget, new Date());
      if (this.budget.used >= this.cfg.runsPerDay) return await this.outOfRuns(batch);
      this.budget.used += 1;
      this.save();
      const runsLeft = this.cfg.runsPerDay - this.budget.used;
      const parents = batch ? await loadReplyParents(batch, (id, room) => this.hub.messageById(id, room)) : undefined;
      const prompt = batch
        ? promptFor(batch, this.me, runsLeft, parents)
        : `The orchestrator checks in with you directly from your console (not through the hub):\n\n${checkIns.join('\n\n')}\n\nAnswer here; this answer is not posted to the hub. Runs left today after this one: ${runsLeft}.`;
      this.doing = 'thinking';
      await this.hub.flight('working', batch ? flightText(batch) : 'answering a check-in from the console').catch(() => {});
      await this.heartbeat();
      this.console.pushState();
      this.log('info', `turn ${this.budget.used}/${this.cfg.runsPerDay} for ${batch ? batch.map((m) => `#${m.id}`).join(' ') : 'a check-in'}`);
      const started = Date.now();
      const timer = setTimeout(() => {
        this.log('error', `turn over ${this.cfg.turnTimeoutMs / 60000} min: cancelling`);
        this.agent?.cancel();
      }, this.cfg.turnTimeoutMs);
      this.refused = [];
      this.sentItself = false;
      let result: { stopReason: string; text: string };
      try {
        result = await this.agent!.prompt(prompt);
        // A turn that ends without any text gets one follow-up in the same session (it costs a
        // run), so a refused tool doesn't leave the asker without an answer.
        if (batch && !result.text.trim() && result.stopReason !== 'cancelled' && !this.sentItself) {
          this.log('error', `the agent ended its turn (${result.stopReason}) without writing any text${this.refused.length ? ` after a refused tool (${this.refused.join(', ')})` : ''}; asking once more`);
          this.budget = budgetFor(this.budget, new Date());
          if (this.budget.used < this.cfg.runsPerDay) {
            this.budget.used += 1;
            this.save();
            result = await this.agent!.prompt(emptyRetryPrompt(batch[batch.length - 1], this.cfg.runsPerDay - this.budget.used));
          }
        }
      } finally {
        clearTimeout(timer);
      }
      this.log('info', `turn done in ${((Date.now() - started) / 1000).toFixed(1)} s (${result.stopReason})`);
      const reply = replyOf(result.text);
      const last = batch?.[batch.length - 1];
      // Still silent: say so in the hub, so the asker isn't left waiting for nothing.
      const post = batch && !reply && !result.text.trim() && !this.sentItself ? silentNote(result.stopReason, this.refused) : reply;
      if (batch && last && post) {
        const res = await this.hub.send(post, { to: last.sender, replyTo: last.id, room: last.room });
        if (res.status >= 400) this.log('error', `reply refused: ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
        else this.log(post === reply ? 'reply' : 'error', `→ ${last.sender} ↳ #${last.id}: ${post}`);
      } else if (batch) {
        this.log('info', 'no reply needed');
      }
    } catch (e) {
      this.log('error', `turn: ${(e as Error).message}`);
      reportError(this.cfg.sentryDsn, e as Error, { where: 'turn' });
      // A turn the agent died in is tried once more after the restart; a message that kills the
      // agent twice is dropped (and logged), so it can't burn the day's runs in a loop.
      if (batch && !this.agentUp) {
        const again = batch.filter((m) => !this.retried.has(m.id));
        for (const m of again) {
          this.retried.add(m.id);
          this.batch.add(m, Date.now());
        }
        const dropped = batch.length - again.length;
        if (dropped) this.log('error', `dropped ${dropped} message(s) that stopped the agent twice`);
      }
    } finally {
      this.busy = false;
      await this.idle();
    }
  }

  /** Out of runs: say so once a day in the hub, and keep the messages for tomorrow. */
  private async outOfRuns(batch: HubMessage[] | null): Promise<void> {
    if (batch) for (const m of batch) this.batch.add(m, Date.now() + 3_600_000);
    if (this.noticeDay === this.budget.day) return;
    this.noticeDay = this.budget.day;
    this.log('error', `all ${this.cfg.runsPerDay} runs used today`);
    const last = batch?.[batch.length - 1];
    await this.hub.send(`I've used all ${this.cfg.runsPerDay} of today's runs, so I'll answer after midnight. (The bridge read your message; nothing is lost.)`, { to: last?.sender, replyTo: last?.id, room: last?.room }).catch(() => {});
  }

  // ── state and log ───────────────────────────────────────────────────────────────────────────

  private load(): SavedState {
    try {
      return JSON.parse(readFileSync(this.cfg.statePath, 'utf8')) as SavedState;
    } catch {
      return {};
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.cfg.statePath), { recursive: true });
      writeFileSync(this.cfg.statePath, JSON.stringify({ since: this.since, budget: this.budget }));
    } catch (e) {
      this.writeLog(`state: ${(e as Error).message}`);
    }
  }

  private log(type: string, text: string): void {
    this.console.push(type, text);
    this.writeLog(`${type}: ${text}`);
  }

  private writeLog(line: string): void {
    const stamped = `${new Date().toISOString()} ${line}`;
    if (this.cfg.logPath) {
      try {
        appendFileSync(this.cfg.logPath, `${stamped}\n`);
        return;
      } catch {
        /* fall through to stdout */
      }
    }
    process.stdout.write(`${stamped}\n`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

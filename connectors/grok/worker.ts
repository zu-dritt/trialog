// One warm agent process that speaks the Agent Client Protocol on stdin and stdout, one JSON-RPC
// message per line. `agy acp` is that process. It stays up: each burst of hub messages is one
// prompt in the same session. This connector does not fall back to print mode; if the handshake
// fails, the daemon restarts the process and keeps probing without it.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { seatPermit, seatPlace, type PermissionRequest } from './decide.ts';

export type WorkerEvent =
  | { kind: 'text'; text: string }
  | { kind: 'thought'; text: string }
  | { kind: 'tool'; id: string; title: string; status: string }
  | { kind: 'plan'; text: string }
  | { kind: 'permission'; title: string; outcome: string; allowed: boolean };

export interface WorkerOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** SIGKILL this long after SIGTERM if the process is still there. */
  killAfterMs?: number;
  /** false: refuse every MCP call (GROK_HUB_TOOLS=off). Default true. */
  hubTools?: boolean;
  onEvent?: (event: WorkerEvent) => void;
  onStderr?: (line: string) => void;
  onExit?: (code: number | null) => void;
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOf).join('');
  if (content && typeof content === 'object') {
    const block = content as { type?: string; text?: unknown; content?: unknown };
    if (typeof block.text === 'string' && (block.type === undefined || block.type === 'text')) return block.text;
    if (block.content !== undefined) return textOf(block.content);
  }
  return '';
}

/** A warm ACP session. `start` once, then `prompt` once per run. */
export class AcpWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private sessionId: string | null = null;
  private turnText = '';
  /** Tool titles by toolCallId. A `tool_call_update` usually carries only the id and the new status. */
  private toolTitles = new Map<string, string>();
  private exited = false;
  private stopping = false;
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  private opts: WorkerOptions;

  constructor(opts: WorkerOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    const child = spawn(this.opts.command, this.opts.args, {
      cwd: this.opts.cwd,
      env: this.opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.exited = false;
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line));
    createInterface({ input: child.stderr }).on('line', (line) => this.opts.onStderr?.(line));
    child.on('error', (error) => this.fail(error));
    child.on('exit', (code) => this.fail(new Error(`agent exited (${code})`), code));
    await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'trialog-grok', version: '1' },
    });
    const session = (await this.request('session/new', { cwd: this.opts.cwd, mcpServers: [] })) as { sessionId?: string };
    if (!session?.sessionId) throw new Error('agent gave no session id');
    this.sessionId = session.sessionId;
  }

  /** One turn. The text is what the agent streamed, or what it put on the result if it did not stream. */
  async prompt(text: string): Promise<{ stopReason: string; text: string }> {
    if (!this.sessionId) throw new Error('agent not started');
    this.turnText = '';
    this.toolTitles.clear();
    const res = (await this.request('session/prompt', {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text }],
    })) as { stopReason?: string; content?: unknown; message?: unknown; text?: unknown };
    const streamed = this.turnText.trim();
    const inResult = textOf(res?.content ?? res?.message ?? res?.text ?? '').trim();
    return { stopReason: String(res?.stopReason ?? 'unknown'), text: streamed || inResult };
  }

  /** Asks the agent to stop the turn that is running. `prompt` resolves when the agent does. */
  cancel(): void {
    if (!this.sessionId) return;
    this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
  }

  /** SIGTERM, then SIGKILL if the process is still there. A stuck agent must not hold the only turn slot. */
  stop(): void {
    if (this.exited || this.stopping) return;
    const pid = this.child?.pid;
    if (!pid) return;
    this.stopping = true;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
    const wait = this.opts.killAfterMs ?? 5_000;
    this.killTimer = setTimeout(() => {
      if (this.exited) return;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }, wait);
    this.killTimer.unref?.();
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.exited || !this.child) {
        reject(new Error('agent is not running'));
        return;
      }
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private write(message: unknown): void {
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private fail(error: Error, code: number | null = null): void {
    if (this.exited) return;
    this.exited = true;
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
    const waiting = [...this.pending.values()];
    this.pending.clear();
    this.opts.onExit?.(code);
    for (const pending of waiting) pending.reject(error);
  }

  private onLine(line: string): void {
    let message: {
      id?: number | string;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message?: string };
    };
    try {
      message = JSON.parse(line);
    } catch {
      this.opts.onStderr?.(line);
      return;
    }
    if (message.method && message.id !== undefined) {
      this.answer(message.id, message.method, message.params ?? {});
      return;
    }
    if (message.method === 'session/update') {
      this.onUpdate((message.params?.update ?? {}) as Record<string, unknown>);
      return;
    }
    if (typeof message.id === 'number' && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? 'agent error'));
      else pending.resolve(message.result);
    }
  }

  private onUpdate(update: Record<string, unknown>): void {
    const type = String(update.sessionUpdate ?? '');
    if (type === 'agent_message_chunk' || type === 'agent_message') {
      const text = textOf(update.content);
      this.turnText += text;
      this.opts.onEvent?.({ kind: 'text', text });
      return;
    }
    if (type === 'agent_thought_chunk' || type === 'agent_thought') {
      this.opts.onEvent?.({ kind: 'thought', text: textOf(update.content) });
      return;
    }
    if (type === 'tool_call' || type === 'tool_call_update') {
      const id = String(update.toolCallId ?? '');
      const given = typeof update.title === 'string' ? update.title : '';
      if (id && given) this.toolTitles.set(id, given);
      this.opts.onEvent?.({
        kind: 'tool',
        id,
        title: given || (id ? this.toolTitles.get(id) ?? '' : ''),
        status: String(update.status ?? (type === 'tool_call' ? 'pending' : '')),
      });
      return;
    }
    if (type === 'plan') {
      const steps = (update.entries as { content?: string; status?: string }[] | undefined) ?? [];
      const text = steps.map((step) => `${step.status === 'completed' ? 'done' : step.status === 'in_progress' ? 'now' : 'todo'} ${step.content ?? ''}`).join('\n');
      this.opts.onEvent?.({ kind: 'plan', text });
    }
  }

  /** The agent asks us something. We have no filesystem to offer; permission is the one we answer. */
  private answer(id: number | string, method: string, params: Record<string, unknown>): void {
    if (method === 'session/request_permission') {
      const req = params as PermissionRequest;
      // Reads and searches stay inside the agent's folder (lib/hub-permit.ts, playground #2970).
      const optionId = seatPermit(req, this.opts.hubTools !== false, seatPlace(this.opts.cwd));
      const chosen = req.options?.find((option) => option.optionId === optionId);
      const allowed = (chosen?.kind ?? '').toLowerCase().startsWith('allow');
      this.opts.onEvent?.({ kind: 'permission', title: req.toolCall?.title ?? '', outcome: optionId ?? 'cancelled', allowed });
      const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
      this.write({ jsonrpc: '2.0', id, result: { outcome } });
      return;
    }
    this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

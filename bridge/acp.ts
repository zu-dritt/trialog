// The agent side of the bridge: one long-running agent process that speaks the Agent Client
// Protocol (ACP, https://agentclientprotocol.com) on stdin/stdout, one JSON-RPC message per line.
// `agy acp` is such a process; so is any other agent with an ACP server. The process stays warm:
// each batch of hub messages becomes one prompt turn in the same session.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export const ACP_PROTOCOL_VERSION = 1;

/** What the agent reports during a turn, reduced to what the console and the status need. */
export type AgentEvent =
  | { kind: 'text'; text: string }
  | { kind: 'thought'; text: string }
  | { kind: 'tool'; id: string; title: string; status: string }
  | { kind: 'plan'; steps: { content: string; status: string }[] }
  | { kind: 'permission'; title: string; outcome: string; allowed: boolean }
  | { kind: 'other'; type: string };

export interface PermissionOption { optionId: string; name?: string; kind?: string }
export interface PermissionRequest { toolCall?: { title?: string; kind?: string }; options?: PermissionOption[] }
/** Picks an option for a permission request, or null to cancel it. */
export type PermissionPolicy = (req: PermissionRequest) => string | null;

/** The hub's own MCP tools (lib/mcp.ts). agy titles them «MCP Tool read_messages». */
export const HUB_TOOLS = ['read_messages', 'send_message', 'wait_for_messages', 'what_waits_on_me', 'roadmap', 'set_flight', 'propose_decision', 'decide'];
// The title must start with the tool's name («MCP Tool roadmap …», «trialog: roadmap», or just
// «roadmap»), so a shell command that merely mentions one («git grep roadmap») doesn't pass for it.
const NAMES = HUB_TOOLS.join('|');
const HUB_TOOL = new RegExp(`^(?:(?:mcp tool\\s+|trialog\\s*[:/_.-]\\s*)(?:${NAMES})\\b.*|(?:${NAMES}))$`, 'i');
/** Kinds that change things or run commands: never allowed by name alone. */
const ACTS = ['execute', 'edit', 'delete', 'move'];

/**
 * The default policy: allow tools that only look (read, search, fetch, think) and the hub's own
 * tools, matched by their whole title, (they act as the agent, with its own token, within the hub's limits); refuse everything
 * else once. The agent's own settings decide first; this only answers what the agent asks.
 */
export function defaultPolicy(req: PermissionRequest): string | null {
  const options = req.options ?? [];
  const kind = req.toolCall?.kind ?? '';
  const title = req.toolCall?.title ?? '';
  const safe = ['read', 'search', 'fetch', 'think'].includes(kind) || (!ACTS.includes(kind) && HUB_TOOL.test(title.trim()));
  const pick = (kinds: string[]) => options.find((o) => o.kind && kinds.includes(o.kind))?.optionId ?? null;
  return safe ? pick(['allow_once', 'allow_always']) : pick(['reject_once', 'reject_always']);
}

/**
 * The text in an update's content, however the agent shapes it: one block (`{type:'text',text}`),
 * a list of blocks, a bare string, or a block wrapping another (`{type:'content',content:{…}}`).
 */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOf).join('');
  if (content && typeof content === 'object') {
    const c = content as { type?: string; text?: unknown; content?: unknown };
    if (typeof c.text === 'string' && (c.type === undefined || c.type === 'text')) return c.text;
    if (c.content !== undefined) return textOf(c.content);
  }
  return '';
}

/** One `session/update` notification as an AgentEvent. */
export function eventOf(update: Record<string, unknown>): AgentEvent {
  const type = String(update.sessionUpdate ?? '');
  switch (type) {
    case 'agent_message_chunk':
    case 'agent_message':
      return { kind: 'text', text: textOf(update.content) };
    case 'agent_thought_chunk':
    case 'agent_thought':
      return { kind: 'thought', text: textOf(update.content) };
    case 'tool_call':
    case 'tool_call_update':
      return { kind: 'tool', id: String(update.toolCallId ?? ''), title: String(update.title ?? ''), status: String(update.status ?? (type === 'tool_call' ? 'pending' : '')) };
    case 'plan':
      return { kind: 'plan', steps: ((update.entries as { content?: string; status?: string }[]) ?? []).map((e) => ({ content: String(e.content ?? ''), status: String(e.status ?? '') })) };
    default:
      return { kind: 'other', type };
  }
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

export interface AgentOptions {
  command: string;
  args: string[];
  cwd: string;
  policy?: PermissionPolicy;
  onEvent?: (e: AgentEvent) => void;
  onExit?: (code: number | null) => void;
  /** Extra lines from the agent's stderr, for the log. */
  onStderr?: (line: string) => void;
}

/** A warm agent: start() once, then prompt() per turn. Turns run one at a time. */
export class AcpAgent {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private sessionId: string | null = null;
  private opts: AgentOptions;
  /** The text the agent wrote in the turn that is running. */
  private turnText = '';
  exited = false;

  constructor(opts: AgentOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    const child = spawn(this.opts.command, this.opts.args, { cwd: this.opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.exited = false;
    createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line));
    createInterface({ input: child.stderr }).on('line', (line) => this.opts.onStderr?.(line));
    child.on('exit', (code) => {
      this.exited = true;
      for (const p of this.pending.values()) p.reject(new Error(`agent exited (${code})`));
      this.pending.clear();
      this.opts.onExit?.(code);
    });
    child.on('error', (e) => {
      this.exited = true;
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
    });
    await this.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'trialog-bridge', version: '1' },
    });
    const session = (await this.request('session/new', { cwd: this.opts.cwd, mcpServers: [] })) as { sessionId?: string };
    if (!session?.sessionId) throw new Error('agent gave no session id');
    this.sessionId = session.sessionId;
  }

  /** Runs one turn and resolves with the stop reason and everything the agent wrote. */
  async prompt(text: string): Promise<{ stopReason: string; text: string }> {
    if (!this.sessionId) throw new Error('agent not started');
    this.turnText = '';
    const res = (await this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] })) as { stopReason?: string; content?: unknown; message?: unknown; text?: unknown };
    // The protocol streams the answer as updates; some agents also (or only) put it in the result.
    const streamed = this.turnText.trim();
    const inResult = textOf(res?.content ?? res?.message ?? res?.text ?? '').trim();
    return { stopReason: String(res?.stopReason ?? 'unknown'), text: streamed || inResult };
  }

  /** Asks the agent to stop the running turn; prompt() then resolves with «cancelled». */
  cancel(): void {
    if (this.sessionId) this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
  }

  stop(): void {
    this.child?.kill();
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.exited || !this.child) return reject(new Error('agent is not running'));
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private write(message: unknown): void {
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(line: string): void {
    let m: { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
    try {
      m = JSON.parse(line);
    } catch {
      this.opts.onStderr?.(line); // not JSON-RPC: a stray log line
      return;
    }
    if (m.method && m.id !== undefined) return this.answer(m.id, m.method, m.params ?? {});
    if (m.method === 'session/update') {
      const event = eventOf((m.params?.update ?? {}) as Record<string, unknown>);
      if (event.kind === 'text') this.turnText += event.text;
      this.opts.onEvent?.(event);
      return;
    }
    if (typeof m.id === 'number' && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message ?? 'agent error'));
      else p.resolve(m.result);
    }
  }

  /** Requests from the agent to us. We offer no file system and no terminal: the agent has its own. */
  private answer(id: number | string, method: string, params: Record<string, unknown>): void {
    if (method === 'session/request_permission') {
      const req = params as PermissionRequest;
      const optionId = (this.opts.policy ?? defaultPolicy)(req);
      const picked = req.options?.find((o) => o.optionId === optionId)?.kind ?? '';
      const allowed = picked.startsWith('allow');
      this.opts.onEvent?.({ kind: 'permission', title: req.toolCall?.title ?? '', outcome: optionId ?? 'cancelled', allowed });
      const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
      return this.write({ jsonrpc: '2.0', id, result: { outcome } });
    }
    this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

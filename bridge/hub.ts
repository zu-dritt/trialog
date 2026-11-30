// The hub side of the bridge: the live stream in, and read ticks, flight, status and replies out,
// all with the agent's own hub token. Nothing here keeps the token anywhere but in memory.
import { messageByIdPath, replyParentFromList, type ReplyParent } from '../lib/hub-permit.ts';
import { parseSse, type HubMessage } from './core.ts';

/** The hub writes at least every 15 s; this much silence means the stream is stalled. */
export const STREAM_IDLE_MS = 60_000;

export class Hub {
  readonly url: string;
  private token: string;

  constructor(url: string, token: string) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
  }

  async call(method: 'GET' | 'PUT' | 'POST', path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* keep the text */
    }
    return { status: res.status, data };
  }

  /** Who I am and who the humans are. */
  async participants(): Promise<{ me: string; humans: Set<string> }> {
    const res = await this.call('GET', '/api/participants');
    const data = res.data as { me?: string; participants?: { name: string; kind: string }[] };
    if (res.status !== 200 || !data.me) throw new Error(`participants: ${res.status}`);
    const humans = new Set((data.participants ?? []).filter((p) => p.kind === 'human').map((p) => p.name));
    return { me: data.me, humans };
  }

  /** One earlier message, for a reply's parent. Null when it is missing or the hub refuses the read. */
  async messageById(id: number, room: string): Promise<ReplyParent | null> {
    if (!Number.isInteger(id) || id < 1) return null;
    const res = await this.call('GET', messageByIdPath(id, room));
    if (res.status !== 200) return null;
    return replyParentFromList(id, res.data);
  }

  /** The newest message id, to start from when there is no saved position. */
  async newestId(room: string): Promise<number> {
    const res = await this.call('GET', `/api/messages?room=${encodeURIComponent(room)}&limit=1`);
    const msgs = (res.data as { messages?: HubMessage[] }).messages ?? [];
    return msgs.length ? msgs[msgs.length - 1].id : 0;
  }

  read(upTo: number) {
    return this.call('PUT', '/api/read', { upTo });
  }

  flight(state: 'working' | 'waiting' | 'idle', text?: string) {
    return this.call('PUT', '/api/flight', state === 'idle' ? { state } : { state, text });
  }

  status(text: string, ttlSeconds: number) {
    return this.call('PUT', '/api/status', { text, ttlSeconds });
  }

  send(text: string, opts: { to?: string | null; replyTo?: number; room?: string }) {
    return this.call('POST', '/api/messages', {
      text,
      ...(opts.to ? { to: opts.to } : {}),
      ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
      ...(opts.room && opts.room !== 'main' ? { room: opts.room } : {}),
    });
  }

  /**
   * Follows one room's live stream from `since` until it ends (the server closes it after 4
   * minutes) or `signal` aborts. Calls onMessages with each batch of new messages, oldest first.
   * The hub writes at least every 15 s (a heartbeat comment when there is no news), so a stream
   * that stays silent for `idleMs` is stalled: it is dropped with an error, and the caller
   * reconnects from its saved position (a half-open connection would otherwise go deaf for ever).
   */
  async stream(
    room: string,
    since: number,
    onMessages: (ms: HubMessage[]) => void | Promise<void>,
    signal: AbortSignal,
    idleMs = STREAM_IDLE_MS,
  ): Promise<void> {
    const local = new AbortController();
    const stop = () => local.abort();
    if (signal.aborted) return; // stopped before we began
    signal.addEventListener('abort', stop);
    let stalled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        local.abort();
      }, idleMs);
    };
    alive();
    try {
      const res = await fetch(`${this.url}/api/stream?since=${since}&room=${encodeURIComponent(room)}`, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'text/event-stream' },
        signal: local.signal,
      });
      if (res.status !== 200 || !res.body) throw new Error(`stream: ${res.status}`);
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(timer); // our own handling of a batch doesn't count as the hub's silence
        buffer += decoder.decode(chunk, { stream: true });
        const { events, rest } = parseSse(buffer);
        buffer = rest;
        for (const e of events) {
          if (e.event === 'messages') await onMessages(JSON.parse(e.data) as HubMessage[]);
          else if (e.event === 'error') throw new Error('stream: server error');
          else if (e.event === 'bye') return;
        }
        alive();
      }
    } catch (e) {
      if (stalled && !signal.aborted) throw new Error(`stream: no data for ${idleMs / 1000} s`);
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
    if (stalled && !signal.aborted) throw new Error(`stream: no data for ${idleMs / 1000} s`);
  }
}

// The hub, spoken as the agent: the live stream in, and read ticks, flight, status and replies out.
// The token stays in memory and is only sent as the Authorization header.
import { messageByIdPath, replyParentFromList, type ReplyParent } from '../../lib/hub-permit.ts';
import { parseSse, type HubMessage } from './decide.ts';
import { stopFrom, type SeatStop } from './seat-stop.ts';

/** The seat's own stop: known (a stop, or null when it runs), or unknown when the hub could not say. */
export type OwnStop = { known: true; stop: SeatStop | null } | { known: false; status: number };

export class HubClient {
  readonly url: string;
  private token: string;
  /**
   * Called when the hub refuses a write with 423: the seat is stopped (docs/api.md, «Stop switch per
   * seat»). Every write goes through `call`, so this one place catches them all.
   */
  onStopped: ((stop: SeatStop) => void) | null = null;

  constructor(url: string, token: string) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
  }

  async call(method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* keep the text */
    }
    if (res.status === 423 && method !== 'GET') {
      const said = stopFrom((data as { stopped?: unknown } | null)?.stopped);
      this.onStopped?.(said ?? { participant: '', stopped_by: '', stopped_at: '' });
    }
    return { status: res.status, data };
  }

  /**
   * GET /api/seats/stops: this seat's own stop. A hub without the switch answers 404, which means
   * «not stopped». Any other failure is unknown, and the caller keeps what it knew.
   */
  async ownStop(): Promise<OwnStop> {
    const res = await this.call('GET', '/api/seats/stops');
    if (res.status === 404) return { known: true, stop: null };
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') return { known: false, status: res.status };
    return { known: true, stop: stopFrom((res.data as { stopped?: unknown }).stopped) };
  }

  async participants(): Promise<{ me: string; humans: Set<string> }> {
    const res = await this.call('GET', '/api/participants');
    const data = res.data as { me?: string; participants?: { name: string; kind: string }[] };
    if (res.status !== 200 || !data?.me) throw new Error(`participants failed (${res.status})`);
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

  /** The newest message id in a room, for a first start that has no saved cursor. */
  async newestId(room: string): Promise<number> {
    const res = await this.call('GET', `/api/messages?room=${encodeURIComponent(room)}&limit=1`);
    if (res.status !== 200) throw new Error(`messages failed (${res.status})`);
    const msgs = (res.data as { messages?: HubMessage[] }).messages ?? [];
    return msgs.length ? msgs[msgs.length - 1].id : 0;
  }

  /**
   * Whether `me` has posted a reply to any message of the batch, in that message's room. With
   * `after`, only a reply newer than that message id counts: the newest of the batch, so a note the
   * connector posted before the turn (the plan quota note, say) does not.
   */
  async repliedTo(me: string, batch: readonly HubMessage[], after = 0): Promise<boolean> {
    if (!batch.length) return false;
    const ids = new Set(batch.map((m) => m.id));
    // Messages after `after` only, which also keeps clear of the page limit after a long pause.
    const since = Math.max(Math.min(...ids), after);
    for (const room of new Set(batch.map((m) => m.room || 'main'))) {
      const res = await this.call('GET', `/api/messages?since=${since}&room=${encodeURIComponent(room)}`);
      if (res.status !== 200) throw new Error(`messages failed (${res.status})`);
      const msgs = (res.data as { messages?: HubMessage[] }).messages ?? [];
      if (msgs.some((m) => m.sender === me && m.id > after && m.reply_to !== null && m.reply_to !== undefined && ids.has(m.reply_to))) return true;
    }
    return false;
  }

  read(upTo: number, room: string) {
    return this.call('PUT', '/api/read', { upTo, room });
  }

  flight(state: 'working' | 'idle', text?: string) {
    return this.call('PUT', '/api/flight', state === 'idle' ? { state } : { state, text });
  }

  status(text: string, ttlSeconds: number) {
    return this.call('PUT', '/api/status', { text, ttlSeconds });
  }

  clearStatus() {
    return this.call('DELETE', '/api/status');
  }

  postMessage(text: string, opts: { to?: string | null; replyTo?: number; room?: string }) {
    return this.call('POST', '/api/messages', {
      text,
      ...(opts.to ? { to: opts.to } : {}),
      ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
      ...(opts.room ? { room: opts.room } : {}),
    });
  }

  /**
   * Follows one room from `since` until the hub says bye (it cuts the stream after about 4 minutes),
   * the connection drops, `signal` aborts, or no bytes arrive for `idleMs`. The hub writes a comment
   * every 15 s when it has nothing else, so a minute of silence means this room has gone deaf.
   * Any byte, including that comment, resets the idle clock. Each `messages` event is handed over in order.
   */
  async stream(room: string, since: number, onMessages: (ms: HubMessage[]) => Promise<void>, signal: AbortSignal, idleMs: number): Promise<void> {
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', stop, { once: true });
    let idle = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        idle = true;
        controller.abort();
      }, idleMs);
    };
    bump();
    try {
      const res = await fetch(`${this.url}/api/stream?since=${since}&room=${encodeURIComponent(room)}`, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (res.status !== 200 || !res.body) throw new Error(`stream ${room} failed (${res.status})`);
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        bump();
        buffer += decoder.decode(chunk, { stream: true });
        const { events, rest } = parseSse(buffer);
        buffer = rest;
        for (const e of events) {
          if (e.event === 'messages') {
            // Handling can take longer than the idle limit. Pause the clock until it returns,
            // then start it again from the next byte we are waiting for.
            clearTimeout(timer);
            try {
              await onMessages(JSON.parse(e.data) as HubMessage[]);
            } finally {
              if (!signal.aborted && !idle) bump();
            }
          } else if (e.event === 'error') throw new Error(`stream ${room} sent an error`);
          else if (e.event === 'bye') return;
        }
      }
    } catch (e) {
      if (idle && !signal.aborted) throw new Error(`stream ${room} went quiet`);
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  }
}

// The hub's stop switch per seat (docs/api.md, «Stop switch per seat»), as this connector keeps it.
// The hub drops a stopped seat's webhook wake-ups and refuses its writes with 423, but this connector
// reads the live stream, not /api/wake, so it must ask on its own: before each run it reads
// GET /api/seats/stops and starts none while its own seat is stopped. A 423 from any write counts as
// «stopped» too. A hub without the switch answers 404 there, which means «not stopped».
//
// The backlog, as the hub does it for webhook wake-ups: what arrives while the seat is stopped is
// read and dropped, not kept, so starting the seat again never ends in a flood of old runs. Only a
// message that arrives after the start wakes it.

/** A stop as the hub shows it. */
export interface SeatStop {
  participant: string;
  stopped_by: string;
  stopped_at: string;
}

/** While stopped, how often the seat asks the hub whether it was started again. */
export const STOP_RECHECK_MS = 30_000;

/** A stop from the hub's JSON (`stopped` of GET /api/seats/stops or of a 423), or null. */
export function stopFrom(value: unknown): SeatStop | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const text = (x: unknown) => (typeof x === 'string' ? x.slice(0, 80) : '');
  return { participant: text(v.participant), stopped_by: text(v.stopped_by), stopped_at: text(v.stopped_at) };
}

/** The one log line when the seat is stopped. */
export function stoppedLine(stop: SeatStop): string {
  const by = stop.stopped_by ? ` by ${stop.stopped_by}` : '';
  const at = stop.stopped_at ? ` at ${stop.stopped_at}` : '';
  return `seat stopped${by}${at}: no runs, and messages are dropped until it is started again`;
}

/** The one log line when the seat is started again. */
export const STARTED_LINE = 'seat started again: new messages start runs; what came while it was stopped is not replayed';

/**
 * The seat's stop as last heard, and when to ask again. `set` says whether it changed, so the
 * connector logs one line per change and not one per message.
 */
export class SeatStopGate {
  private current: SeatStop | null = null;
  private askedAt = -Infinity;
  readonly recheckMs: number;

  constructor(recheckMs = STOP_RECHECK_MS) {
    this.recheckMs = recheckMs;
  }

  get stop(): SeatStop | null {
    return this.current;
  }

  /** Records what the hub said. Returns the change, or null when it is the same as before. */
  set(stop: SeatStop | null): 'stopped' | 'started' | null {
    const was = this.current !== null;
    this.current = stop;
    if (stop && !was) return 'stopped';
    if (!stop && was) return 'started';
    return null;
  }

  asked(now: number): void {
    this.askedAt = now;
  }

  /** While stopped, true once `recheckMs` has passed since the hub was last asked. */
  due(now: number): boolean {
    return this.current !== null && now - this.askedAt >= this.recheckMs;
  }
}

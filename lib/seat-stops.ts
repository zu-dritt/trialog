// The stop switch per seat (roadmap card rm_8fab33e9f2e4764c), the rules: the orchestrator stops an
// agent's seat, and until it is started again the hub sends that seat no wake-ups and refuses its
// writes. The table and the store methods are in lib/store.ts (migrations/025-seat-stops.sql).
//
// Where it holds:
// - Writes: in `safe()` (lib/http.ts), which wraps every route handler. A request that is not a read
//   (GET, HEAD, OPTIONS) and carries an agent's token is checked before its handler runs. One place,
//   so a route added later is covered too. The MCP endpoint skips the check on its own request:
//   each tool call goes through the same wrapped handlers, so a stopped seat can still read there.
// - Wake-ups: a webhook wake-up for a stopped seat is closed as failed with STOPPED_WAKE_ERROR when
//   its job runs (lib/webhook.ts), as the guard does, so starting a seat again never ends in a flood
//   of old wake-ups. No reminder either (lib/re-wake.ts). GET /api/wake answers no messages and says
//   `stopped`, so a listener that polls starts no run.
import { senderFromAuth } from './core';
import { ConfigError, loadRoster } from './participants';
import type { Participant } from './shared';
import type { SeatStop, Store } from './store';

/** The error a wake-up is recorded with when its seat is stopped. */
export const STOPPED_WAKE_ERROR = 'Not sent: the orchestrator stopped this seat.';

/** The status a stopped seat's write is refused with: 423 Locked, which no other refusal uses. */
export const STOPPED_STATUS = 423;

/** A stop as the API shows it. */
export interface SeatStopView {
  participant: string;
  stopped_by: string;
  stopped_at: string;
}

export const stopView = (s: SeatStop): SeatStopView => ({ participant: s.participant, stopped_by: s.stoppedBy, stopped_at: s.stoppedAt });

/** What a stopped seat is told when it writes. */
export function stoppedWriteError(stop: SeatStop): string {
  return `Stopped: the orchestrator stopped the seat "${stop.participant}" at ${stop.stoppedAt}. `
    + 'The hub refuses its writes and sends it no wake-ups until the orchestrator starts it again. Start no new run.';
}

/** The names of every stopped seat. */
export async function stoppedNames(store: Store): Promise<Set<string>> {
  return new Set((await store.seatStops()).map((s) => s.participant));
}

/** This seat's stop, or null when it runs. */
export async function stopOf(store: Store, participant: string): Promise<SeatStop | null> {
  return (await store.seatStops()).find((s) => s.participant === participant) ?? null;
}

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The refusal for a write by a stopped seat, or null. Only a request that is not a read and carries
 * an agent's token asks the store: a human's seat can't be stopped, and a request without a valid
 * token is left to its handler (401). A broken PARTICIPANTS setting is left to the handler too, which
 * reports it.
 */
export async function stoppedWriteRefusal(request: Request, store: () => Promise<Store>, roster?: readonly Participant[]): Promise<Response | null> {
  if (READS.has(request.method.toUpperCase())) return null;
  let sender: string | null;
  let participants: readonly Participant[];
  try {
    sender = senderFromAuth(request.headers.get('authorization'));
    participants = roster ?? loadRoster().participants;
  } catch (e) {
    if (e instanceof ConfigError) return null;
    throw e;
  }
  if (!sender || participants.find((p) => p.name === sender)?.kind !== 'agent') return null;
  const stop = await stopOf(await store(), sender);
  if (!stop) return null;
  return Response.json(
    { error: stoppedWriteError(stop), stopped: stopView(stop) },
    { status: STOPPED_STATUS, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
  );
}

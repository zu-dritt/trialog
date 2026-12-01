// A missed wake-up (card «Grok misses hub wake-ups», hub #2283): the hub delivered a wake-up to an
// agent, but ten minutes later the agent has neither read past that message nor said anything. The
// hub can't see inside the agent (its connector may be busy with another turn), but it can say this
// much, and the page shows it: «woken 10:04, nothing since» and «stuck» on the agent's chip.
//
// Worked out on read from what the hub already keeps (wake deliveries, read positions, when it last
// heard from the agent), so nothing new is stored.
import type { Message } from './core';
import type { ReadPosition } from './shared';
import type { WakeDelivery } from './store';

/** How long after a delivered wake-up silence counts as missed. */
export const MISSED_WAKE_MINUTES = 10;
/** Older wake-ups are not looked at: by then the heartbeat has long turned grey anyway. */
export const MISSED_WAKE_LOOKBACK_HOURS = 6;
/** How many of the latest messages (every room) are looked at. */
export const MISSED_WAKE_SCAN = 200;
const MINUTE = 60_000;

export interface MissedWake { message_id: number; room: string; woken_at: string }

/**
 * The oldest delivered wake-up to `agent` that it has let pass: delivered at least ten minutes ago
 * (and within the last six hours), the agent's read position in that room is still before the
 * message, and the hub hasn't heard from the agent since the delivery. Null when there is none.
 */
export function missedWakeOf(input: MissedWakeInput): MissedWake | null {
  return missedWakesOf(input)[0] ?? null;
}

interface MissedWakeInput {
  agent: string;
  wakes: readonly WakeDelivery[];
  messages: readonly Pick<Message, 'id' | 'room'>[];
  reads: readonly ReadPosition[];
  heardAt: string | null;
  now: number;
}

/** Every delivered wake-up `agent` has let pass (the rule of missedWakeOf), oldest first; for the reminder (lib/re-wake.ts). */
export function missedWakesOf(input: MissedWakeInput): MissedWake[] {
  const { agent, wakes, messages, reads, heardAt, now } = input;
  const heard = heardAt ? Date.parse(heardAt) : Number.NEGATIVE_INFINITY;
  const roomOf = new Map(messages.map((m) => [m.id, m.room]));
  const readUpTo = (room: string) => reads.find((r) => r.participant === agent && r.room === room)?.up_to ?? 0;
  const missed = wakes
    .filter((w) => w.participant === agent && w.status === 'delivered')
    .map((w) => ({ w, at: Date.parse(w.updated_at), room: roomOf.get(w.message_id) }))
    .filter(({ w, at, room }) => room !== undefined && Number.isFinite(at)
      && now - at >= MISSED_WAKE_MINUTES * MINUTE && now - at <= MISSED_WAKE_LOOKBACK_HOURS * 60 * MINUTE
      && heard < at && readUpTo(room) < w.message_id)
    .sort((a, b) => a.at - b.at || a.w.message_id - b.w.message_id);
  return missed.map(({ w, room }) => ({ message_id: w.message_id, room: room!, woken_at: w.updated_at }));
}

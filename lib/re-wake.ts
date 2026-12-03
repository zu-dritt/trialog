// One reminder for a missed wake-up (card «Code Red: every agent answers within minutes», hub side).
// When the hub delivered a wake-up to an agent and ten minutes later the agent has neither read past
// that message nor said anything (lib/missed-wake.ts, the «stuck» chip), the hub wakes it once more:
// the same message, its payload marked `reminder` and its preview starting «reminder: #n waits for you».
//
// At most once per message and agent, across server instances, with no new table: the reminder is
// claimed by posting one hub notice in the Workshop room, «Reminder: #42 to grok: …», with
// Store.addHubNoticeOnce (one locked step, so two instances can't both claim it). The notice is only
// the mark and a line for the record: it wakes no one and, being the hub's own message, doesn't count
// toward the guard. The reminder itself is a real wake delivery to the agent's target.
//
// Not during quiet hours (TRIALOG_QUIET_HOURS), not while the guard holds that room's wake-ups back,
// and not on a hub without a Workshop room (no mark, so no reminder). Looked at on a participant's
// authenticated request, at most once a minute per server instance, in the background.
import { waitUntil } from '@vercel/functions';
import type { Message } from './core';
import { workshopRoom } from './guard';
import { lastHeard } from './health';
import { MISSED_WAKE_SCAN, missedWakesOf, type MissedWake } from './missed-wake';
import { inQuietHours } from './paging';
import { loadRoster } from './participants';
import { stoppedNames } from './seat-stops';
import type { Participant } from './shared';
import type { Store, WakeDelivery } from './store';
import { getWakeup } from './webhook';

/** Every reminder notice starts with this. */
export const REMINDER_PREFIX = 'Reminder: #';
/** How often one server instance looks for missed wake-ups. */
export const REMIND_EVERY_MS = 60_000;

/** The notice's own start, the mark for one message and agent: «Reminder: #42 to grok:». */
export function reminderPrefix(messageId: number, agent: string): string {
  return `${REMINDER_PREFIX}${messageId} to ${agent}:`;
}

/**
 * «Reminder: #42 to grok: woken 10:04, nothing since; the hub tries one reminder wake.» Posted before
 * the wake (it is the claim), so it says what the hub tries, which stays true whatever the target
 * answers (Google's review of PR 272, #2508). A failed reminder gets a line of its own (reminderFailed).
 */
export function reminderNotice(missed: MissedWake, agent: string, timeZone = 'Europe/Zurich'): string {
  const at = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(missed.woken_at));
  return `${reminderPrefix(missed.message_id, agent)} woken ${at}, nothing since; the hub tries one reminder wake.`;
}

/** «Reminder: #42 to grok: the reminder wake was not delivered (HTTP 500).» The reason is the delivery's public error. */
export function reminderFailed(messageId: number, agent: string, reason: string | null): string {
  return `${reminderPrefix(messageId, agent)} the reminder wake was not delivered${reason ? ` (${reason})` : ''}.`;
}

/** What the round needs from the wake-up runner: whether it is held back, and the reminder itself. */
export interface Reminder {
  heldBack(room: string): Promise<boolean>;
  /** The agent's wake-up target, or null when it has none (any more): then there is nothing to remind with. */
  credentialsFor(agent: string): Promise<unknown>;
  remind(row: { message_id: number; participant: string; sender: Message['sender']; recipient: Message['recipient']; text: string; room: string }): Promise<WakeDelivery | null>;
}

export interface Reminded { agent: string; message_id: number; delivered: boolean }

/** One look: every missed wake-up not reminded yet gets its notice, then its reminder wake. */
export async function remindMissedWakes(store: Store, wakeup: Reminder, options: {
  now?: number; roster?: readonly Participant[]; quietHours?: string; room?: string;
} = {}): Promise<Reminded[]> {
  const { now = Date.now(), roster = loadRoster().participants, quietHours = process.env.TRIALOG_QUIET_HOURS, room = workshopRoom() } = options;
  if (inQuietHours(now, quietHours)) return [];
  // Without the Workshop room there is nowhere to put the mark: no reminder rather than one per look.
  if (!(await store.getRoom(room))) return [];
  const [messages, reads, flights, statuses] = await Promise.all([
    store.list({ limit: MISSED_WAKE_SCAN, room: null }),
    store.listReads(null),
    store.listFlights(),
    store.listStatuses(),
  ]);
  const wakes = await store.listWakes(messages.map((m) => m.id));
  const byId = new Map(messages.map((m) => [m.id, m]));
  // A stopped seat (lib/seat-stops.ts) gets no reminder, and no notice that it missed one.
  const stopped = await stoppedNames(store);
  const done: Reminded[] = [];
  for (const p of roster) {
    if (p.kind !== 'agent' || stopped.has(p.name)) continue;
    const heardAt = lastHeard({ flight: flights.find((f) => f.participant === p.name), status: statuses.find((s) => s.participant === p.name) });
    for (const missed of missedWakesOf({ agent: p.name, wakes, messages, reads, heardAt, now })) {
      const m = byId.get(missed.message_id);
      if (!m || await wakeup.heldBack(m.room)) continue;
      // No target any more: claiming would mark a reminder that can't go out.
      if (!(await wakeup.credentialsFor(p.name))) continue;
      // The claim: only the instance whose notice lands sends the reminder.
      const prefix = reminderPrefix(missed.message_id, p.name);
      const notice = await store.addHubNoticeOnce({ room, prefix, decide: (last) => (last === null ? reminderNotice(missed, p.name) : null) });
      if (!notice) continue;
      const delivery = await wakeup.remind({ message_id: m.id, participant: p.name, sender: m.sender, recipient: m.recipient, text: m.text, room: m.room });
      const delivered = delivery?.status === 'delivered';
      if (!delivered) {
        // Said in Workshop too, so the line above isn't the last word. Its prefix is the same mark.
        await store.addHubNoticeOnce({ room, prefix: `${prefix} the reminder wake was not`, decide: (last) => (last === null ? reminderFailed(m.id, p.name, delivery?.error ?? 'no wake-up target') : null) });
      }
      done.push({ agent: p.name, message_id: m.id, delivered });
    }
  }
  return done;
}

const instance = globalThis as unknown as { __trialogReWake?: { at: number; job: Promise<unknown> | null } };

/**
 * On a participant's authenticated request (lib/http.ts): at most once a minute per server instance,
 * in the background (waitUntil), so no request waits for it. A failure is logged; the next minute
 * tries again.
 */
export function scheduleReminders(getStore: () => Promise<Store>, now = Date.now()): void {
  const last = instance.__trialogReWake;
  if (last && (last.job || now - last.at < REMIND_EVERY_MS)) return;
  const state: { at: number; job: Promise<unknown> | null } = { at: now, job: null };
  instance.__trialogReWake = state;
  state.job = getStore()
    .then((store) => remindMissedWakes(store, getWakeup(store), { now }))
    .catch((e: unknown) => console.error('[trialog] reminder wake failed:', e instanceof Error ? e.message : String(e)))
    .finally(() => { state.job = null; });
  waitUntil(state.job);
}

/** For tests. */
export function resetRemindersForTests(): void { instance.__trialogReWake = undefined; }

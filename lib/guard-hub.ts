// The server side of the loop and cost guard (the rules are in lib/guard.ts): what the guard says
// right now, and the hub's notice after a message that trips it or nears the daily limit.
import type { Message } from './core';
import { activitySince, budgetOf, guardLimits, guardReviewLimit, guardState, guardTimeZone, headsUpGiven, inARowLimitOf, noticeFor, noticeRecipient, rowsForBudget, workshopLimits, workshopRoom, type GuardBudget, type GuardLimits, type GuardState } from './guard';
import { loadRoster } from './participants';
import type { Participant } from './shared';
import type { Store } from './store';

export interface GuardContext {
  /** Left out: the PARTICIPANTS setting. */
  roster?: readonly Participant[];
  /** The main budget's limits. Left out: the GUARD_* settings. */
  limits?: GuardLimits;
  /** Workshop's room and limits. Left out: GUARD_WORKSHOP_ROOM and the GUARD_WORKSHOP_* settings. */
  workshop?: { room?: string; limits?: GuardLimits };
  /** Milliseconds. Left out: now. */
  now?: number;
  /** Whose midnight starts the day. Left out: GUARD_TZ, else Europe/Zurich. */
  timeZone?: string;
  /** The in-a-row cap for a review or merge thread. Left out: GUARD_IN_A_ROW_REVIEW. */
  reviewLimit?: number;
}

const resolve = (ctx: GuardContext) => ({
  roster: ctx.roster ?? loadRoster().participants,
  main: ctx.limits ?? guardLimits(),
  shop: ctx.workshop?.limits ?? workshopLimits(),
  workshop: ctx.workshop?.room ?? workshopRoom(),
  now: ctx.now ?? Date.now(),
  timeZone: ctx.timeZone ?? guardTimeZone(),
  reviewLimit: ctx.reviewLimit ?? guardReviewLimit(),
});

/** The budget a room's messages count toward, by the settings (or `ctx`). */
export function budgetForRoom(room: string, ctx: GuardContext = {}): GuardBudget {
  return budgetOf(room, ctx.workshop?.room ?? workshopRoom());
}

/** The guard of one budget as it stands now (left out: the main one): the counts and the limit that holds wake-ups back, if any. */
export async function currentGuard(store: Store, ctx: GuardContext = {}, budget: GuardBudget = 'main'): Promise<GuardState> {
  const { roster, main, shop, workshop, now, timeZone, reviewLimit } = resolve(ctx);
  const rows = rowsForBudget(await store.recentActivity(activitySince(now, timeZone)), budget, roster, workshop);
  return guardState(rows, roster, budget === 'workshop' ? shop : main, now, timeZone, reviewLimit);
}

/**
 * Call after a message has been stored. When that message trips the guard of its room's budget, or
 * brings that budget's day to 80% of its limit, the hub posts one notice in the same room, to the human when there is one
 * (lib/guard.ts says when exactly). Returns the notice, or null. Never throws: the message is
 * already stored, and its sender must not get an error because of the guard.
 *
 * Before and after are worked out from the same rows, cut at this message's id, so two messages
 * that arrive at once can't both claim to be the one that crossed the line.
 */
export async function postGuardNotice(store: Store, message: Pick<Message, 'id' | 'sender' | 'room'>, ctx: GuardContext = {}): Promise<Message | null> {
  try {
    const { roster, main, shop, workshop, now, timeZone, reviewLimit } = resolve(ctx);
    // Only an agent message can trip the guard or bring the day nearer its limit.
    if (!roster.some((p) => p.name === message.sender && p.kind === 'agent')) return null;
    // Only the budget of the message's room: a Workshop message never counts toward the main one.
    const budget = budgetOf(message.room, workshop);
    const limits = budget === 'workshop' ? shop : main;
    const rows = rowsForBudget(await store.recentActivity(activitySince(now, timeZone)), budget, roster, workshop);
    const before = guardState(rows.filter((r) => r.id < message.id), roster, limits, now, timeZone, reviewLimit);
    const afterRows = rows.filter((r) => r.id <= message.id);
    const after = guardState(afterRows, roster, limits, now, timeZone, reviewLimit);
    // The notice names the cap that this run actually reached, 30 for a review thread and 12 otherwise.
    const cap = inARowLimitOf(afterRows, roster, limits, now, reviewLimit);
    const shown = { ...limits, inARow: Number.isFinite(cap) ? cap : limits.inARow };
    const notice = noticeFor(before, after, shown, headsUpGiven(rows, now, timeZone), budget);
    if (!notice) return null;
    return await store.add({ sender: 'hub', recipient: noticeRecipient(roster), text: notice.text, room: message.room });
  } catch (e) {
    console.error('[trialog] guard notice failed:', e instanceof Error ? e.message : String(e));
    return null;
  }
}

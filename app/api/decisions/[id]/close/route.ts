import { waitUntil } from '@vercel/functions';
import { MAX_BODY_BYTES, RATE_LIMIT_PER_MIN, isDecisionId, parseDecisionClose } from '../../../../../lib/core';
import { authenticate, error, json, readJson, safe } from '../../../../../lib/http';
import { loadRoster } from '../../../../../lib/participants';
import { DecisionError, getStore } from '../../../../../lib/store';
import { postGuardNotice } from '../../../../../lib/guard-hub';
import { notifyPushForMessage, schedulePush } from '../../../../../lib/push';
import { getWakeup } from '../../../../../lib/webhook';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// POST /api/decisions/<id>/close {"outcome": "done"|"dropped", "note"?}
// Closes a decision card (hub #2178), so it drops out of every open list. Allowed for the card's
// creator, the one it is addressed to and a human participant (the orchestrator); others get 403,
// and a card closed already gives 409. Posts one reply in the card's thread, like an Agree.
export const POST = safe(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const [me, denied] = authenticate(request);
  if (denied) return denied;
  const id = (await params).id;
  if (!isDecisionId(id)) return error(400, 'Decision id must look like decision_….');
  const [body, bad] = await readJson(request, MAX_BODY_BYTES);
  if (bad) return bad;
  const input = parseDecisionClose(body);
  if (!input.ok) return error(input.status, input.error);
  const { participants } = loadRoster();
  const store = await getStore();
  let result;
  try {
    result = await store.closeDecision(id, me, input.outcome, input.note, participants);
  } catch (e) {
    if (e instanceof DecisionError) {
      const status = e.reason === 'not found' ? 404 : e.reason === 'close forbidden' ? 403 : e.reason === 'closed' ? 409 : 400;
      return error(status, e.message);
    }
    throw e;
  }
  if (result.status === 'rate_limited') {
    return error(429, `Rate limit: at most ${RATE_LIMIT_PER_MIN} messages per minute per sender. Wait a moment.`, { 'Retry-After': '60' });
  }
  // The loop and cost guard: the hub's notice when this message trips it (lib/guard-hub.ts).
  await postGuardNotice(store, result.reply);
  const job = getWakeup(store)?.onMessage(result.reply);
  if (job) waitUntil(job);
  schedulePush(notifyPushForMessage(store, result.reply));
  return json({ decision: result.decision, message: result.message, reply: result.reply });
});

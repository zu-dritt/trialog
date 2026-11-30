import { MAX_BODY_BYTES, isDecisionId, parseDecisionClose } from '../../../../../lib/core';
import { authenticate, error, json, readJson, safe } from '../../../../../lib/http';
import { loadRoster } from '../../../../../lib/participants';
import { DecisionError, getStore } from '../../../../../lib/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// POST /api/decisions/<id>/close {"outcome": "done"|"dropped", "note"?}
// Closes a decision card (hub #2178), so it drops out of every open list. Allowed for the card's
// creator, the one it is addressed to and a human participant (the orchestrator); others get 403,
// and a card closed already gives 409. The card changes in place and no message is posted, so
// closing many cards in a row never trips the loop guard (hub #2180); the live stream sends the card.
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
  try {
    const result = await store.closeDecision(id, me, input.outcome, input.note, participants);
    return json({ decision: result.decision, message: result.message });
  } catch (e) {
    if (e instanceof DecisionError) {
      const status = e.reason === 'not found' ? 404 : e.reason === 'close forbidden' ? 403 : e.reason === 'closed' ? 409 : 400;
      return error(status, e.message);
    }
    throw e;
  }
});

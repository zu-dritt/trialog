import { boardReport } from '../../../lib/board';
import { BUILD_NUMBER, PR_NUMBER, VERSION } from '../../../lib/build';
import { authenticate, json, safe } from '../../../lib/http';
import { loadHealth } from '../../../lib/health-load';
import { loadRoster } from '../../../lib/participants';
import { loadPrsDay } from '../../../lib/prs-day';
import { getStore } from '../../../lib/store';
import { repoOf } from '../../links';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/board → the «Where are we» board (lib/board.ts): four tiles (merged today, the build live
// on this hub, the roadmap's «Now» cards, runs left when a seat reports them) and one line per thing
// in flight (open pull requests into playground, «Now» cards, open decision cards to a human), each
// with a dot (green moving, amber waiting on an agent, red waiting on a human) and who it waits on.
// Read only, any participant's token. GitHub is read as for /api/prs/day and /api/health (cached).
export const GET = safe(async (request: Request) => {
  const [, denied] = authenticate(request);
  if (denied) return denied;
  const store = await getStore();
  const now = Date.now();
  const [prsDay, roadmap, health, cards] = await Promise.all([
    loadPrsDay(store, null, now),
    store.listRoadmap(),
    loadHealth(store, now),
    store.listDecisions(null, 'open'),
  ]);
  const messages = await store.listMessagesByIds(cards.map((c) => c.message_id));
  const recipientOf = new Map(messages.map((m) => [m.id, m.recipient ?? null]));
  const decisions = cards.map((decision) => ({ decision, recipient: recipientOf.get(decision.message_id) ?? null }));
  return json(boardReport({
    now, roster: loadRoster().participants, repo: repoOf(process.env.TRIALOG_REPO), prsDay, roadmap, health: health.report,
    decisions, flights: health.flights, statuses: health.statuses, build: { version: VERSION, build: BUILD_NUMBER, pr: PR_NUMBER }, merged: health.merges.map((m) => m.number),
  }));
});

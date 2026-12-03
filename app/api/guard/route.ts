import { activitySince, guardLimits, guardReport, guardReviewLimit, guardTimeZone, workshopLimits, workshopRoom } from '../../../lib/guard';
import { authenticate, json, safe } from '../../../lib/http';
import { loadRoster } from '../../../lib/participants';
import { getStore } from '../../../lib/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/guard → the loop and cost guard (lib/guard.ts), main budget (every room but Workshop):
// the limits, the in-a-row cap of the current run (`inARowLimit`: 30 for a review or merge thread, 12
// otherwise), the counts now, which limit holds wake-ups back (or null), agent messages per hour and
// agent for the last 24 hours, and how many pauses there were today. The day limit counts today, from
// midnight in GUARD_TZ (default Europe/Zurich). `workshop`: Workshop's own budget in short. Any
// participant may ask; it reads at most the last 25 hours of messages.
export const GET = safe(async (request: Request) => {
  const [, denied] = authenticate(request);
  if (denied) return denied;
  const store = await getStore();
  const now = Date.now();
  const timeZone = guardTimeZone();
  const rows = await store.recentActivity(activitySince(now, timeZone));
  return json(guardReport(rows, loadRoster().participants, guardLimits(), now, { room: workshopRoom(), limits: workshopLimits() }, timeZone, guardReviewLimit()));
});

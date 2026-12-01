import { authenticate, json, safe } from '../../../lib/http';
import { loadHealth } from '../../../lib/health-load';
import { getStore } from '../../../lib/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/health → for each agent: the heartbeat (green under 10 minutes since its last message,
// status or flight, amber from 10, grey from 20), the one-word flight state, whether it waits on a
// human, and its last merged pull request (lib/health.ts). It is worked out from what the hub already
// keeps, so nothing is stored. Merges come from GitHub for TRIALOG_REPO (cached five minutes); without
// it, or when GitHub is out of reach, `last_merge` is null. `missed_wake` is a delivered wake-up the
// agent let pass for 10 minutes (no read past it, no word since), from the latest 200 messages.
export const GET = safe(async (request: Request) => {
  const [, denied] = authenticate(request);
  if (denied) return denied;
  return json((await loadHealth(await getStore())).report);
});

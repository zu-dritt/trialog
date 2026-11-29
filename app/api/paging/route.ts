import { authenticate, json, safe } from '../../../lib/http';
import { pagingSettings } from '../../../lib/paging';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/paging → the rules the push sender uses (lib/paging.ts): each level's interruption level
// and chime, the hourly budgets per agent and person, and quiet hours (TRIALOG_QUIET_HOURS as set,
// whether it can be read, and whether it holds now). Read-only; nothing is stored. The phone's
// Paging screen shows it.
export const GET = safe(async (request: Request) => {
  const [, denied] = authenticate(request);
  if (denied) return denied;
  return json(pagingSettings());
});

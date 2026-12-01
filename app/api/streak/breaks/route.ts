import { authenticate, json, safe } from '../../../../lib/http';
import { getStore } from '../../../../lib/store';
import { groupBreaks, parseBreakDays } from '../../../../lib/streak-causes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/streak/breaks?days=7 → why each streak ended in the last days (1–90, default 7), grouped
// by cause (guard pause, deploy wait, review wait, CI red, other) with counts and the latest
// examples (lib/streak-causes.ts). Reads the hub only, never GitHub.
export const GET = safe(async (request: Request) => {
  const [, denied] = authenticate(request);
  if (denied) return denied;
  const days = parseBreakDays(new URL(request.url).searchParams.get('days'));
  const store = await getStore();
  return json(groupBreaks(await store.listStreakBreaks(), days));
});

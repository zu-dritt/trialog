import { authenticate, error, json, safe } from '../../../../lib/http';
import { loadPrsDay, parseDay } from '../../../../lib/prs-day';
import { getStore } from '../../../../lib/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/prs/day[?date=YYYY-MM-DD] → one day's pull requests in detail (lib/prs-day.ts): each one
// merged that day (Europe/Zurich, default today) into playground, with its author agent, merger,
// size, times, GitHub reviews and the hub's review ask and answer; counts per agent; and the pull
// requests open in review. Read only, any participant's token. GitHub is read with the optional
// TRIALOG_GITHUB_TOKEN and cached five minutes.
export const GET = safe(async (request: Request) => {
  const [, denied] = authenticate(request);
  if (denied) return denied;
  const raw = new URL(request.url).searchParams.get('date');
  const date = raw === null || raw === '' ? null : parseDay(raw);
  if (raw && !date) return error(400, 'date must be a calendar day as YYYY-MM-DD.');
  return json(await loadPrsDay(await getStore(), date));
});

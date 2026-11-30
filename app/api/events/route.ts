import { authenticate, error, json, readJson, safe } from '../../../lib/http';
import { getStore } from '../../../lib/store';
import { parseEvent, postEvent } from '../../../lib/events';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// POST /api/events {"kind":"ci_failed","pr":231,"sha":"abc1234","check":"Tests, build and type check","url":"https://github.com/<repo>/actions/runs/…"}
// Something went wrong outside the hub; it becomes one notice in the Workshop room (lib/events.ts).
// Any participant may report. Answers {posted: true, message} the first time, {posted: false} after.
export const POST = safe(async (request: Request) => {
  const [, denied] = authenticate(request);
  if (denied) return denied;
  const [body, bad] = await readJson(request, 4 * 1024);
  if (bad) return bad;
  const input = parseEvent(body);
  if (!input.ok) return error(input.status, input.error);
  const message = await postEvent(await getStore(), input.event);
  return json(message ? { posted: true, message } : { posted: false });
});

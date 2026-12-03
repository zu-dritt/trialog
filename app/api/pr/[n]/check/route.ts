import { authenticate, error, json, readJson, safe } from '../../../../../lib/http';
import { runCheck } from '../../../../../lib/run-check';
import { openVercelBox } from '../../../../../lib/run-check-vercel';
import { getStore } from '../../../../../lib/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// Start, fetch, install and at most 120 s of the command, then the delete (lib/run-check.ts).
export const maxDuration = 300;

// POST /api/pr/<n>/check {command} → runs that command on the head of pull request n in a fresh
// sandbox with the network off, and answers {check, text}: the exit code, the times and the end of
// the output. The same facts go to Workshop as the hub's line. Otherwise it answers why not: 400,
// 429 (the caps), 502 (the sandbox did not start), or 503 when this hub runs no checks.
export const POST = safe(async (request: Request, { params }: { params: Promise<{ n: string }> }) => {
  const [caller, denied] = authenticate(request);
  if (denied) return denied;
  const { n } = await params;
  if (!/^\d{1,6}$/.test(n)) return error(404, 'No such pull request.');
  const [body, bad] = await readJson(request, 8 * 1024);
  if (bad) return bad;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return error(400, 'Send {"command": "npx vitest run tests/…"}.');
  const answer = await runCheck(await getStore(), { caller, number: Number(n), command: (body as { command?: unknown }).command }, openVercelBox);
  return json(answer.data, answer.status);
});

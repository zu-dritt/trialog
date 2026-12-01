import { authenticate, error, json, readJson, safe } from '../../../../../lib/http';
import { mergePullRequest } from '../../../../../lib/pr-merge';
import { getStore } from '../../../../../lib/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// POST /api/pr/<n>/merge {sha, note?} → squash-merges pull request n into playground for a reviewer
// in MERGE_PR_AGENTS, at the head commit it approved, when every rule in lib/pr-merge.ts holds.
// Otherwise it answers why not: 400, 403, 404, 409, 429, 502, or 503 when merging is not set up.
export const POST = safe(async (request: Request, { params }: { params: Promise<{ n: string }> }) => {
  const [caller, denied] = authenticate(request);
  if (denied) return denied;
  const { n } = await params;
  if (!/^\d{1,6}$/.test(n)) return error(404, 'No such pull request.');
  const [body, bad] = await readJson(request, 8 * 1024);
  if (bad) return bad;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return error(400, 'Send {"sha": "<the head commit you approved>", "note": "…"}.');
  const { sha, note } = body as { sha?: unknown; note?: unknown };
  const answer = await mergePullRequest(await getStore(), { caller, number: Number(n), sha, note });
  return json(answer.data, answer.status);
});

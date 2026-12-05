import { waitUntil } from '@vercel/functions';
import { MAX_BODY_BYTES, parseMessageInput } from '../../../../../lib/core';
import { postGuardNotice } from '../../../../../lib/guard-hub';
import { authenticate, error, json, readJson, safe } from '../../../../../lib/http';
import { loadRoster } from '../../../../../lib/participants';
import { mergePullRequest, type ReviewPost } from '../../../../../lib/pr-merge';
import { notifyPushForMessage, schedulePush } from '../../../../../lib/push';
import { getStore } from '../../../../../lib/store';
import { getWakeup } from '../../../../../lib/webhook';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// POST /api/pr/<n>/merge {sha, note?, review?, to?, reply_to?} → squash-merges pull request n into
// playground for a reviewer in MERGE_PR_AGENTS, at the head commit it approved, when every rule in
// lib/pr-merge.ts holds. Otherwise it answers why not: 400, 403, 404, 409, 429, 502, or 503 when
// merging is not set up. «review» is the caller's review with its line «Approved PR <n> @ <sha>»:
// the hub posts it as the caller's own message (to «to», answering «reply_to») before it merges, and
// it counts for the guard, wakes and notifies like any message.
export const POST = safe(async (request: Request, { params }: { params: Promise<{ n: string }> }) => {
  const [caller, denied] = authenticate(request);
  if (denied) return denied;
  const { n } = await params;
  if (!/^\d{1,6}$/.test(n)) return error(404, 'No such pull request.');
  const [body, bad] = await readJson(request, MAX_BODY_BYTES);
  if (bad) return bad;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return error(400, 'Send {"sha": "<the head commit you approved>", "note": "…", "review": "…"}.');
  const { sha, note, review: text, to, reply_to } = body as { sha?: unknown; note?: unknown; review?: unknown; to?: unknown; reply_to?: unknown };
  let review: ReviewPost | undefined;
  if (text !== undefined) {
    const input = parseMessageInput({ text, to, reply_to }, loadRoster().names);
    if (!input.ok) return error(input.status, input.error.replace(/"text"/g, '"review"'));
    review = { text: input.text, recipient: input.recipient, pinned: input.pinned, replyTo: input.replyTo };
  } else if (to !== undefined || reply_to !== undefined) {
    return error(400, '"to" and "reply_to" go with a "review".');
  }
  const store = await getStore();
  const answer = await mergePullRequest(store, { caller, number: Number(n), sha, note, review });
  if (answer.review) {
    await postGuardNotice(store, answer.review);
    const job = getWakeup(store).onMessage(answer.review);
    if (job) waitUntil(job);
    schedulePush(notifyPushForMessage(store, answer.review));
  }
  return json(answer.data, answer.status);
});

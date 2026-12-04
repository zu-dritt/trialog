import { authenticate, error, json, safe } from '../../../../../lib/http';
import { workshopRoom } from '../../../../../lib/guard';
import { sandboxChecksOn, sandboxChecksText, type PrSandboxCheck } from '../../../../../lib/pr-checks';
import { PR_IMAGES_MAX, PrReviewError, cleanRepoPath, prFileAtHead, prFileText, prImage, prReview, prReviewText } from '../../../../../lib/pr-review';
import { getStore } from '../../../../../lib/store';
import { repoOf } from '../../../../links';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/pr/<n>/review → {review, text}: the pull request for a reviewer without a shell (hub #2202):
// title, state, head SHA, changed files with + and −, CI check runs and the unified diff (at most
// 400 KB, cut at a line, with a note). GET /api/pr/<n>/review?path=lib/x.ts → {file, text}: that whole
// file at the PR's head. GET /api/pr/<n>/review?image=2 → the second picture of the review's «Images»
// list, as the image itself (hub #2979): fetched by the hub from this repository's pr-media branch or
// a GitHub attachment only, PNG, JPEG or WebP, at most 2 MB. Read-only, for this hub's TRIALOG_REPO
// only (lib/pr-review.ts). Without path or image the answer also names the pull request's earlier
// sandbox checks (run_check), from the hub's own lines in Workshop (lib/pr-checks.ts); when they
// cannot be read, the review still comes.
export const GET = safe(async (request: Request, { params }: { params: Promise<{ n: string }> }) => {
  const [, denied] = authenticate(request);
  if (denied) return denied;
  const repo = repoOf(process.env.TRIALOG_REPO);
  if (!repo) return error(404, 'This hub has no repository set (TRIALOG_REPO), so it reads no pull requests.');
  const { n } = await params;
  if (!/^\d{1,6}$/.test(n)) return error(404, 'No such pull request.');
  const search = new URL(request.url).searchParams;
  const rawPath = search.get('path');
  const rawImage = search.get('image');
  try {
    if (rawImage !== null) {
      if (rawPath !== null) return error(400, 'Ask for a path or an image, not both.');
      const k = /^\d{1,3}$/.test(rawImage) ? Number(rawImage) : 0;
      if (k < 1 || k > PR_IMAGES_MAX) return error(400, `"image" must be a picture's number from the review's Images list, 1 to ${PR_IMAGES_MAX}.`);
      const picture = await prImage(repo, Number(n), k);
      if (!picture) return error(404, 'No such pull request.');
      return new Response(new Uint8Array(picture.data), {
        headers: { 'Content-Type': picture.content_type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" },
      });
    }
    if (rawPath !== null) {
      const path = cleanRepoPath(rawPath);
      if (!path) return error(400, '"path" must be a file path inside the repository, like lib/store.ts.');
      const file = await prFileAtHead(repo, Number(n), path);
      if (!file) return error(404, `No such pull request, or no ${path} at its head.`);
      return json({ file: { number: file.number, head_sha: file.head_sha, path: file.path, bytes: file.bytes, cut: file.cut }, text: prFileText(file) });
    }
    const review = await prReview(repo, Number(n));
    if (!review) return error(404, 'No such pull request.');
    const { diff: _diff, ...rest } = review;
    let checks: PrSandboxCheck[] | null = null;
    try {
      checks = await sandboxChecksOn(await getStore(), workshopRoom(), Number(n));
    } catch (e) {
      console.error(`[trialog] pull_request ${n}: the sandbox checks could not be read:`, e instanceof Error ? e.message : String(e));
    }
    const checksText = checks ? sandboxChecksText(checks) : 'Sandbox checks (run_check): the hub could not read them just now.';
    return json({ review: rest, sandbox_checks: checks, text: prReviewText(review, checksText) });
  } catch (e) {
    if (e instanceof PrReviewError) return error(e.status, e.message);
    throw e;
  }
});

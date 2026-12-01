import { authenticate, error, json, safe } from '../../../../../lib/http';
import { PrReviewError, cleanRepoPath, prFileAtHead, prFileText, prReview, prReviewText } from '../../../../../lib/pr-review';
import { repoOf } from '../../../../links';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/pr/<n>/review → {review, text}: the pull request for a reviewer without a shell (hub #2202):
// title, state, head SHA, changed files with + and −, CI check runs and the unified diff (at most
// 400 KB, cut at a line, with a note). GET /api/pr/<n>/review?path=lib/x.ts → {file, text}: that whole
// file at the PR's head. Read-only, for this hub's TRIALOG_REPO only (lib/pr-review.ts).
export const GET = safe(async (request: Request, { params }: { params: Promise<{ n: string }> }) => {
  const [, denied] = authenticate(request);
  if (denied) return denied;
  const repo = repoOf(process.env.TRIALOG_REPO);
  if (!repo) return error(404, 'This hub has no repository set (TRIALOG_REPO), so it reads no pull requests.');
  const { n } = await params;
  if (!/^\d{1,6}$/.test(n)) return error(404, 'No such pull request.');
  const rawPath = new URL(request.url).searchParams.get('path');
  try {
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
    return json({ review: rest, text: prReviewText(review) });
  } catch (e) {
    if (e instanceof PrReviewError) return error(e.status, e.message);
    throw e;
  }
});

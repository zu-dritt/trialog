import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { NextConfig } from 'next';
import pkg from './package.json';
import { pullRequestOf, versionLabel } from './lib/build';
import { supervisorLink } from './lib/demo';

// An opaque id for this build, new on every build (and on every start of the dev server). The
// server reports it and the page knows the one it was built with; when they differ, the page tells
// the reader that a newer version is available. TRIALOG_BUILD_ID can set it, for a test or a
// build pipeline that has an id of its own. It is not a secret and says nothing about the host.
const buildId = process.env.TRIALOG_BUILD_ID || randomBytes(6).toString('hex');

// The version people say («v0.3», from package.json), the build and the pull request the deployed
// commit came from. Vercel hands over the commit message; elsewhere git is asked, and without git
// there is simply no pull request number. The Playground deploy sets TRIALOG_BUILD_NUMBER to the
// count of commits on playground (scripts/playground-deploy.js), which only goes up; any other build
// (the live hub, a laptop) keeps the pull request number as its build, as before.
function lastCommitMessage(): string {
  if (process.env.VERCEL_GIT_COMMIT_MESSAGE) return process.env.VERCEL_GIT_COMMIT_MESSAGE;
  try {
    return execFileSync('git', ['log', '-1', '--format=%s'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}
const version = versionLabel(pkg.version);
const pullRequest = pullRequestOf(lastCommitMessage());
const buildNumber = process.env.TRIALOG_BUILD_NUMBER || pullRequest;

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // When Vercel sets VERCEL_DEPLOYMENT_ID at build time, Next stamps client
  // scripts with ?dpl=… so Skew Protection can keep serving an open tab its
  // own build after a release. Left unset locally, so tests and a laptop build
  // stay unchanged.
  deploymentId: process.env.VERCEL_DEPLOYMENT_ID || undefined,
  // Next 16 with Turbopack on Vercel otherwise treats /_next/static/immutable
  // as not needing ?dpl=. Those filenames change every build, so an open tab
  // would still miss its scripts. Turn that off so the deployment id is on
  // the script URLs.
  supportsImmutableAssets: false,
  // Written into the server code and the page code at build time, so both carry the same value.
  env: { TRIALOG_BUILD_ID: buildId, TRIALOG_VERSION: version, TRIALOG_BUILD_NUMBER: buildNumber, TRIALOG_PR_NUMBER: pullRequest, TRIALOG_DEMO: process.env.TRIALOG_DEMO === '1' ? '1' : '', TRIALOG_DEMO_URL: process.env.TRIALOG_DEMO_URL ?? '', TRIALOG_SUPERVISOR_URL: supervisorLink(process.env.TRIALOG_SUPERVISOR_URL, process.env.TRIALOG_DEMO === '1') ?? '', TRIALOG_REPO: process.env.TRIALOG_REPO ?? '', TRIALOG_REPO_PREFIXES: process.env.TRIALOG_REPO_PREFIXES ?? '', TRIALOG_ENV_LABEL: process.env.TRIALOG_ENV_LABEL ?? '' },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        ],
      },
    ];
  },
};

export default nextConfig;

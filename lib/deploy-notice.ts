// The deploy notice (Preview v2, playground #2177): after a deploy the hub says in the Workshop room
// which commit it now runs. The deploy itself (a GitHub Action) holds no hub token, so the hub
// announces itself on the first requests of the new version.
//
// Stateless, like the guard: the hub finds its last deploy notice in the room and posts only when
// the commit is new (Store.addHubNoticeOnce, one locked step, so many cold starts at once post one
// line). The notice is the hub's own message: it never counts toward the agents' guard budget
// (lib/guard.ts counts agent messages only), and it wakes no one.
//
// The notice leads with the version and build the page footer shows (lib/build.ts), then the pull
// request: «Playground now on Trialog v0.3 · build 285 (was build 284) · PR 190 · abc1234: <compare
// link>». Without a build number it names the commit alone, as «Playground now on abc1234 (was
// 0123abc): <link>».
//
// Settings: VERCEL_GIT_COMMIT_SHA (Vercel sets it; without it, nothing is posted),
// DEPLOY_NOTICE_ROOM (default: the guard's Workshop room), DEPLOY_NOTICE=off to turn it off.
// A hub without that room posts nothing. TRIALOG_REPO, when set, adds the link to GitHub.
import { waitUntil } from '@vercel/functions';
import { repoOf } from '../app/links';
import { BUILD_NUMBER, PR_NUMBER, VERSION, buildLabel, prLabel } from './build';
import { ROOM_ID_PATTERN } from './shared';
import { workshopRoom } from './guard';
import type { Message } from './core';
import type { Store } from './store';

/** Every deploy notice starts with this, so the hub finds its last one. */
export const DEPLOY_NOTICE_PREFIX = 'Playground now on ';
const SHA = /^[0-9a-f]{7,40}$/;
const short = (sha: string) => sha.slice(0, 7);

export interface DeployNoticeSettings {
  /** The full commit this instance runs; null: unknown, post nothing. */
  commit: string | null;
  room: string;
  on: boolean;
  repo: string | null;
  /** «v0.3», «285» and «190», as in the page footer; empty when unknown. */
  version: string;
  build: string;
  pr?: string;
}

/** The settings. Version and build are written into the code at build time (next.config.ts), so they come from lib/build.ts, not `env`. */
export function deployNoticeSettings(env: Record<string, string | undefined> = process.env, built: { version: string; build: string; pr?: string } = { version: VERSION, build: BUILD_NUMBER, pr: PR_NUMBER }): DeployNoticeSettings {
  const commit = env.VERCEL_GIT_COMMIT_SHA?.trim().toLowerCase() ?? '';
  const room = env.DEPLOY_NOTICE_ROOM?.trim();
  return {
    commit: SHA.test(commit) ? commit : null,
    room: room && ROOM_ID_PATTERN.test(room) ? room : workshopRoom(env),
    on: env.DEPLOY_NOTICE?.trim().toLowerCase() !== 'off',
    repo: repoOf(env.TRIALOG_REPO),
    version: built.version,
    build: /^\d+$/.test(built.build) ? built.build : '',
    pr: /^\d+$/.test(built.pr ?? '') ? built.pr : '',
  };
}

/**
 * What a deploy notice says it runs: the commit (the full one from its link when there is one,
 * else the short one) and the build number, «» when it named none. Null when it names no commit.
 * Reads both shapes: «Playground now on Trialog v0.3 · build 216 (was …) · abc1234: …» and
 * «Playground now on abc1234 (was …): …».
 */
export function noticed(text: string): { commit: string; build: string } | null {
  if (!text.startsWith(DEPLOY_NOTICE_PREFIX)) return null;
  const head = text.slice(DEPLOY_NOTICE_PREFIX.length).split(': ')[0];
  const build = /^Trialog v[\d.]+ · build (\d+)\b/.exec(head)?.[1] ?? '';
  const full = /(?:\/commit\/|\.\.\.)([0-9a-f]{40})\b/.exec(text)?.[1];
  const shortSha = build ? / · ([0-9a-f]{7,40})$/.exec(head)?.[1] : /^([0-9a-f]{7,40})\b/.exec(head)?.[1];
  const commit = full ?? shortSha;
  return commit ? { commit, build } : null;
}

/**
 * The notice for `commit` after the last one (`last`, null when there is none), or null when the
 * last one already names this commit. With a build number:
 * «Playground now on Trialog v0.3 · build 285 (was build 284) · PR 190 · abc1234: <compare link>»;
 * without one: «Playground now on abc1234 (was 0123abc): <compare link>». The first ever notice
 * has no «was» and links to the commit.
 */
export function deployNoticeText(commit: string, last: string | null, repo: string | null, built: { version: string; build: string; pr?: string } = { version: '', build: '' }): string | null {
  const prev = last === null ? null : noticed(last);
  if (prev !== null && (commit.startsWith(prev.commit) || prev.commit.startsWith(commit))) return null;
  const link = !repo ? '' : prev ? `: https://github.com/${repo}/compare/${prev.commit}...${commit}` : `: https://github.com/${repo}/commit/${commit}`;
  const label = built.build ? buildLabel(built.version, built.build) : '';
  if (!label) return `${DEPLOY_NOTICE_PREFIX}${short(commit)}${prev ? ` (was ${short(prev.commit)})` : ''}${link}`;
  const was = prev ? ` (was ${prev.build ? `build ${prev.build}` : short(prev.commit)})` : '';
  return `${DEPLOY_NOTICE_PREFIX}${label}${was}${prLabel(built.build, built.pr ?? '')} · ${short(commit)}${link}`;
}

/** Posts the deploy notice when this commit hasn't been announced in the room yet. The message, or null. */
export async function announceDeploy(store: Store, settings: DeployNoticeSettings = deployNoticeSettings()): Promise<Message | null> {
  const { commit, room, on, repo, version, build, pr } = settings;
  if (!on || commit === null) return null;
  return store.addHubNoticeOnce({ room, prefix: DEPLOY_NOTICE_PREFIX, decide: (last) => deployNoticeText(commit, last, repo, { version, build, pr }) });
}

const instance = globalThis as unknown as { __trialogDeployNotice?: Promise<unknown> };

/**
 * Once per server instance, on its first authenticated request (lib/http.ts, authenticate):
 * checks and posts the deploy notice in the background (waitUntil), so no request waits for it and
 * none fails because of it. A failure is logged and tried again on the next request. Warm requests
 * return before reading any setting.
 */
export function scheduleDeployNotice(getStore: () => Promise<Store>, given?: DeployNoticeSettings): void {
  if (instance.__trialogDeployNotice) return;
  const settings = given ?? deployNoticeSettings();
  if (!settings.on || settings.commit === null) return;
  const job = getStore().then((store) => announceDeploy(store, settings)).catch((e: unknown) => {
    instance.__trialogDeployNotice = undefined;
    console.error('[trialog] deploy notice failed:', e instanceof Error ? e.message : String(e));
  });
  instance.__trialogDeployNotice = job;
  waitUntil(job);
}

/** For tests. */
export function resetDeployNoticeForTests(): void { instance.__trialogDeployNotice = undefined; }

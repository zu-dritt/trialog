// The deploy notice (Preview v2, playground #2177): after a deploy the hub says in the Workshop room
// which commit it now runs. The deploy itself (a GitHub Action) holds no hub token, so the hub
// announces itself on the first requests of the new version.
//
// Stateless, like the guard: the hub finds its last deploy notice in the room and posts only when
// the commit is new (Store.addHubNoticeOnce, one locked step, so many cold starts at once post one
// line). The notice is the hub's own message: it never counts toward the agents' guard budget
// (lib/guard.ts counts agent messages only), and it wakes no one.
//
// Settings: VERCEL_GIT_COMMIT_SHA (Vercel sets it; without it, nothing is posted),
// DEPLOY_NOTICE_ROOM (default: the guard's Workshop room), DEPLOY_NOTICE=off to turn it off.
// A hub without that room posts nothing. TRIALOG_REPO, when set, adds the link to GitHub.
import { waitUntil } from '@vercel/functions';
import { repoOf } from '../app/links';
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
}

export function deployNoticeSettings(env: Record<string, string | undefined> = process.env): DeployNoticeSettings {
  const commit = env.VERCEL_GIT_COMMIT_SHA?.trim().toLowerCase() ?? '';
  const room = env.DEPLOY_NOTICE_ROOM?.trim();
  return {
    commit: SHA.test(commit) ? commit : null,
    room: room && ROOM_ID_PATTERN.test(room) ? room : workshopRoom(env),
    on: env.DEPLOY_NOTICE?.trim().toLowerCase() !== 'off',
    repo: repoOf(env.TRIALOG_REPO),
  };
}

/** The commit a deploy notice names: the full one from its link when there is one, else the short one. */
export function noticedCommit(text: string): string | null {
  const full = /(?:\/commit\/|\.\.\.)([0-9a-f]{40})\b/.exec(text)?.[1];
  if (full) return full;
  return new RegExp(`^${DEPLOY_NOTICE_PREFIX}([0-9a-f]{7,40})\\b`).exec(text)?.[1] ?? null;
}

/**
 * The notice for `commit` after the last one (`last`, null when there is none), or null when the
 * last one already names this commit. «Playground now on abc1234 (was 0123abc): <compare link>».
 */
export function deployNoticeText(commit: string, last: string | null, repo: string | null): string | null {
  const was = last === null ? null : noticedCommit(last);
  if (was !== null && (commit.startsWith(was) || was.startsWith(commit))) return null;
  if (was === null) return `${DEPLOY_NOTICE_PREFIX}${short(commit)}${repo ? `: https://github.com/${repo}/commit/${commit}` : ''}`;
  return `${DEPLOY_NOTICE_PREFIX}${short(commit)} (was ${short(was)})${repo ? `: https://github.com/${repo}/compare/${was}...${commit}` : ''}`;
}

/** Posts the deploy notice when this commit hasn't been announced in the room yet. The message, or null. */
export async function announceDeploy(store: Store, settings: DeployNoticeSettings = deployNoticeSettings()): Promise<Message | null> {
  const { commit, room, on, repo } = settings;
  if (!on || commit === null) return null;
  return store.addHubNoticeOnce({ room, prefix: DEPLOY_NOTICE_PREFIX, decide: (last) => deployNoticeText(commit, last, repo) });
}

const instance = globalThis as unknown as { __trialogDeployNotice?: Promise<unknown> };

/**
 * Once per server instance, on its first request: checks and posts the deploy notice in the
 * background (waitUntil), so no request waits for it and none fails because of it. A failure is
 * logged and tried again on the next request.
 */
export function scheduleDeployNotice(getStore: () => Promise<Store>, settings: DeployNoticeSettings = deployNoticeSettings()): void {
  if (instance.__trialogDeployNotice || !settings.on || settings.commit === null) return;
  const job = getStore().then((store) => announceDeploy(store, settings)).catch((e: unknown) => {
    instance.__trialogDeployNotice = undefined;
    console.error('[trialog] deploy notice failed:', e instanceof Error ? e.message : String(e));
  });
  instance.__trialogDeployNotice = job;
  waitUntil(job);
}

/** For tests. */
export function resetDeployNoticeForTests(): void { instance.__trialogDeployNotice = undefined; }

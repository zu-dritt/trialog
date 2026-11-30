// Events become cards (roadmap card «Events become cards: failed CI, failed deploy, errors in the
// logs»). Something that went wrong outside the hub (for now: a red CI check on a pull request) is
// reported with POST /api/events and becomes one hub notice in the Workshop room:
// «❌ CI red on PR 231 · Tests, build and type check · abc1234: <run link>».
//
// Any participant's token may call it, so the input is held tight: the kind is one of a fixed list,
// every field has a strict shape, the link must point into the repository, and the notice is built
// from those fields only, never from free text. One notice per pull request, check and commit
// (Store.addHubNoticeOnce, one locked step), so reporting the same red run twice posts once. The
// notice is the hub's own message: it wakes no one and never counts toward the guard's budget.
// Nothing new is stored, so there is no migration.
import { repoOf } from '../app/links';
import { workshopRoom } from './guard';
import type { Message } from './core';
import type { Store } from './store';

export const EVENT_KINDS = ['ci_failed'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const EVENT_CHECK_MAX = 80;
export const EVENT_PR_MAX = 999_999;
/** Event notices one caller may cause per hour (they post as the hub, outside the senders' own limit). */
export const EVENTS_PER_HOUR = 20;
export const EVENT_URL_MAX = 300;
/** The repository links must point into when TRIALOG_REPO is not set. */
export const EVENT_DEFAULT_REPO = 'zu-dritt/trialog';
export const CI_FAILED_PREFIX = '❌ CI red on PR ';

export interface CiFailedEvent { kind: 'ci_failed'; pr: number; sha: string; check: string; url: string }

type Parsed = { ok: true; event: CiFailedEvent } | { ok: false; status: number; error: string };

// A check's name as GitHub Actions shows it: letters, digits, spaces and a few marks. No Markdown,
// no brackets, no quotes, no line breaks, so it can't turn into a link or a mention in the notice.
const CHECK = /^[A-Za-z0-9][A-Za-z0-9 ,.()_\-/]*$/;
const SHA = /^[0-9a-f]{7,40}$/;
// After the repository prefix: a plain path with an optional query or fragment, no spaces, no ')' or '<>'.
const URL_REST = /^[A-Za-z0-9._~/?=&%#:+-]*$/;

/** The repository a link must point into: TRIALOG_REPO, else zu-dritt/trialog. */
export function eventRepo(env: Record<string, string | undefined> = process.env): string {
  return repoOf(env.TRIALOG_REPO) ?? EVENT_DEFAULT_REPO;
}

const bad = (error: string): Parsed => ({ ok: false, status: 400, error });

/**
 * Whether `url` is a plain link into the repository, as a browser would open it. A prefix check
 * alone isn't enough: «…/trialog/../../other-org/x» starts with the prefix, but a browser drops the
 * dot segments and lands elsewhere. So the link must already be in the form the URL parser gives
 * back (no dot segments left to drop), on github.com over https, with no encoded dot or slash.
 */
export function inRepo(url: string, repo: string): boolean {
  const prefix = `https://github.com/${repo}/`;
  if (url.length > EVENT_URL_MAX || url.length === prefix.length || !url.startsWith(prefix) || !URL_REST.test(url.slice(prefix.length))) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  return u.href === url && u.protocol === 'https:' && u.host === 'github.com' && u.pathname.startsWith(`/${repo}/`) && !/%2e|%2f/i.test(u.pathname);
}

/** Checks a body like {"kind":"ci_failed","pr":231,"sha":"abc1234","check":"Tests, build and type check","url":"https://github.com/<repo>/actions/runs/1"}. */
export function parseEvent(body: unknown, repo: string = eventRepo()): Parsed {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('Body must be a JSON object: {"kind": "ci_failed", "pr", "sha", "check", "url"}.');
  const b = body as Record<string, unknown>;
  if (typeof b.kind !== 'string' || !(EVENT_KINDS as readonly string[]).includes(b.kind)) return bad(`"kind" must be one of: ${EVENT_KINDS.join(', ')}.`);
  if (typeof b.pr !== 'number' || !Number.isSafeInteger(b.pr) || b.pr < 1 || b.pr > EVENT_PR_MAX) return bad(`"pr" must be a whole number from 1 to ${EVENT_PR_MAX}.`);
  const sha = typeof b.sha === 'string' ? b.sha.toLowerCase() : '';
  if (!SHA.test(sha)) return bad('"sha" must be 7–40 hex characters.');
  if (typeof b.check !== 'string' || b.check.length < 1 || b.check.length > EVENT_CHECK_MAX || !CHECK.test(b.check) || /\s{2,}|\s$/.test(b.check)) {
    return bad(`"check" must be the check's name: 1–${EVENT_CHECK_MAX} letters, digits, spaces and , . ( ) _ - /`);
  }
  const prefix = `https://github.com/${repo}/`;
  if (typeof b.url !== 'string' || !inRepo(b.url, repo)) return bad(`"url" must be a link of at most ${EVENT_URL_MAX} characters starting with ${prefix}`);
  return { ok: true, event: { kind: 'ci_failed', pr: b.pr, sha, check: b.check, url: b.url } };
}

/** The part of the notice that names the red run; the same run always gives the same head. */
export function ciFailedHead(e: Pick<CiFailedEvent, 'pr' | 'sha' | 'check'>): string {
  return `${CI_FAILED_PREFIX}${e.pr} · ${e.check} · ${e.sha.slice(0, 7)}`;
}

/** «❌ CI red on PR 231 · Tests, build and type check · abc1234: <link>». */
export function ciFailedText(e: CiFailedEvent): string {
  return `${ciFailedHead(e)}: ${e.url}`;
}

/** Posts the notice in the Workshop room unless this run was already reported. The message, or null (already reported, or no such room). */
export async function postEvent(store: Store, e: CiFailedEvent, room: string = workshopRoom()): Promise<Message | null> {
  // The head ends in «: » in the text, so «PR 23 …» is never mistaken for «PR 231 …».
  return store.addHubNoticeOnce({ room, prefix: `${ciFailedHead(e)}: `, decide: (last) => (last === null ? ciFailedText(e) : null) });
}

// The cap per caller. A notice posts as the hub, so the senders' own limit doesn't hold it back; this
// does: at most EVENTS_PER_HOUR posted notices per caller in any hour. Kept per server instance (no
// table for it): enough to stop a loop of reports, which is what it is for.
const posted = new Map<string, number[]>();
const HOUR_MS = 60 * 60_000;

/** Whether `caller` may cause one more notice now. */
export function eventAllowed(caller: string, now = Date.now()): boolean {
  const recent = (posted.get(caller) ?? []).filter((t) => now - t < HOUR_MS);
  posted.set(caller, recent);
  return recent.length < EVENTS_PER_HOUR;
}

/** Counts one posted notice against `caller`. */
export function eventPosted(caller: string, now = Date.now()): void {
  posted.set(caller, [...(posted.get(caller) ?? []), now]);
}

/** For tests. */
export function resetEventLimitForTests(): void { posted.clear(); }

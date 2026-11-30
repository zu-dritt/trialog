import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HubMessage } from '../connectors/grok/decide.ts';
import {
  REVIEW_DIFF_MAX_BYTES,
  REVIEW_DIFF_MAX_PER_TURN,
  publicDiffUrl,
  reviewDiffNote,
  reviewLinksIn,
} from '../connectors/grok/review-diff.ts';

const PULL = 'https://github.com/zu-dritt/trialog/pull/12.diff';
const COMPARE = 'https://github.com/zu-dritt/trialog/compare/playground...cursor/foo-b99f.diff';
const PATCH_PULL = 'https://patch-diff.githubusercontent.com/raw/zu-dritt/trialog/pull/12.diff';

const msg = (id: number, recipient: string | null, text: string): HubMessage => ({
  id,
  sender: 'david',
  recipient,
  text,
  created_at: '2026-11-29T16:00:00.000Z',
  room: 'main',
  reply_to: null,
});

interface Call {
  url: string;
  init?: RequestInit;
}

function callsOf(fetchImpl: typeof fetch): Call[] {
  return (fetchImpl as typeof fetch & { calls: Call[] }).calls;
}

function mockFetch(handler: (url: string, init: RequestInit | undefined, call: number) => Response | Promise<Response>): typeof fetch {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
    calls.push({ url: target, init });
    return handler(target, init, calls.length);
  }) as typeof fetch & { calls: Call[] };
  impl.calls = calls;
  return impl;
}

function ok(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location, 'set-cookie': 'session=not-a-token' } });
}

function assertNoCredentials(init: RequestInit | undefined): void {
  const headers = new Headers(init?.headers);
  expect(headers.get('authorization')).toBeNull();
  expect(headers.get('cookie')).toBeNull();
  expect([...headers.keys()].some((name) => /token|authorization|cookie|secret/i.test(name))).toBe(false);
  expect(init?.credentials).toBe('omit');
  expect(init?.redirect).toBe('manual');
  expect(init?.method).toBe('GET');
}

describe('review links', () => {
  it('reads a pull and a compare link, including the allowed suffixes', () => {
    expect(reviewLinksIn('see github.com/zu-dritt/trialog/pull/12')).toEqual([{ kind: 'pull', number: '12' }]);
    expect(reviewLinksIn('https://github.com/zu-dritt/trialog/pull/12/')).toEqual([{ kind: 'pull', number: '12' }]);
    expect(reviewLinksIn('https://github.com/zu-dritt/trialog/pull/12/files?w=1#diff')).toEqual([{ kind: 'pull', number: '12' }]);
    expect(reviewLinksIn('https://github.com/zu-dritt/trialog/pull/12/commits/')).toEqual([{ kind: 'pull', number: '12' }]);
    expect(reviewLinksIn('https://github.com/zu-dritt/trialog/pull/12.diff')).toEqual([{ kind: 'pull', number: '12' }]);
    expect(reviewLinksIn('https://github.com/Zu-Dritt/Trialog/pull/12')).toEqual([{ kind: 'pull', number: '12' }]);
    expect(reviewLinksIn('(https://github.com/zu-dritt/trialog/compare/playground...cursor/foo-b99f)')).toEqual([
      { kind: 'compare', base: 'playground', head: 'cursor/foo-b99f' },
    ]);
    expect(reviewLinksIn('https://github.com/zu-dritt/trialog/compare/playground...main.diff')).toEqual([
      { kind: 'compare', base: 'playground', head: 'main' },
    ]);
    expect(publicDiffUrl({ kind: 'pull', number: '12' })).toBe(PULL);
    expect(publicDiffUrl({ kind: 'compare', base: 'playground', head: 'cursor/foo-b99f' })).toBe(COMPARE);
  });

  it('ignores every other host, owner and repository', () => {
    const ignored = [
      'https://gitlab.com/zu-dritt/trialog/pull/12',
      'https://github.com/other/trialog/pull/12',
      'https://github.com/zu-dritt/other/pull/12',
      'https://github.com.evil.test/zu-dritt/trialog/pull/12',
      'https://evil.test/github.com/zu-dritt/trialog/pull/12',
      'https://user:secret@github.com/zu-dritt/trialog/pull/12',
      'http://github.com/zu-dritt/trialog/pull/12',
      'https://www.github.com/zu-dritt/trialog/pull/12',
      'https://github.com/zu-dritt/trialog/issues/12',
      'https://github.com/zu-dritt/trialog/pull/12/checks',
      'https://github.com/zu-dritt/trialog/compare/a..b',
      'https://github.com/zu-dritt/trialog/compare/playground...main.patch',
      'notgithub.com/zu-dritt/trialog/pull/12',
    ];
    for (const text of ignored) expect(reviewLinksIn(text), text).toEqual([]);
  });
});

describe('saving a public diff for Google', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'grok-review-'));

  it('fetches a pull and a compare for Google and names the file for read_file', async () => {
    const cwd = dir();
    const fetchImpl = mockFetch(async (url) => ok(`diff ${url}`));
    const note = await reviewDiffNote([
      msg(7, 'google', 'pull https://github.com/zu-dritt/trialog/pull/12/files?k=query-not-a-credential#h'),
      msg(8, 'Google', 'compare github.com/zu-dritt/trialog/compare/playground...cursor/foo-b99f/'),
    ], { cwd, fetchImpl });
    const calls = callsOf(fetchImpl);
    expect(calls.map((call) => call.url)).toEqual([PULL, COMPARE]);
    for (const call of calls) assertNoCredentials(call.init);
    expect(note).toContain('no token');
    expect(note).toContain('read_file reviews/7.diff');
    expect(note).toContain('read_file reviews/8.diff');
    expect(note).not.toContain('query-not-a-credential');
    expect(readFileSync(join(cwd, 'reviews', '7.diff'), 'utf8')).toBe(`diff ${PULL}`);
    expect(readFileSync(join(cwd, 'reviews', '8.diff'), 'utf8')).toBe(`diff ${COMPARE}`);
  });

  it('does not fetch when the recipient is not Google', async () => {
    const fetchImpl = mockFetch(async () => ok('diff'));
    const text = 'https://github.com/zu-dritt/trialog/pull/12 and https://github.com/zu-dritt/trialog/compare/a...b';
    const note = await reviewDiffNote([
      msg(1, null, text),
      msg(2, 'grok', text),
      msg(3, 'claude', text),
      msg(4, 'david', text),
    ], { cwd: dir(), fetchImpl });
    expect(note).toBe('');
    expect(callsOf(fetchImpl)).toEqual([]);
  });

  it('fetches only the message addressed to Google', async () => {
    const fetchImpl = mockFetch(async () => ok('diff --git a/x b/x\n'));
    const note = await reviewDiffNote([
      msg(2, 'david', 'https://github.com/zu-dritt/trialog/pull/3'),
      msg(4, 'google', 'https://github.com/other/repo/pull/9 and https://github.com/zu-dritt/trialog/pull/12'),
    ], { cwd: dir(), fetchImpl });
    expect(callsOf(fetchImpl).map((call) => call.url)).toEqual([PULL]);
    expect(note).toContain('read_file reviews/4.diff');
    expect(note).not.toContain('pull 3');
    expect(note).not.toContain('other/repo');
  });

  it('fetches for a desk seat: a message to it or naming it, not one to google (hub #2447)', async () => {
    const fetchImpl = mockFetch(async () => ok('diff --git a/x b/x\n'));
    const note = await reviewDiffNote([
      msg(5, 'google', 'https://github.com/zu-dritt/trialog/pull/3'),
      msg(6, 'google-desk-1', 'https://github.com/zu-dritt/trialog/pull/12'),
      msg(7, 'claude', '@google-desk-1 also https://github.com/zu-dritt/trialog/compare/playground...cursor/foo-b99f'),
      msg(8, 'claude', '@google-desk-10 not me https://github.com/zu-dritt/trialog/pull/4'),
    ], { cwd: dir(), fetchImpl, me: 'google-desk-1' });
    expect(callsOf(fetchImpl).map((call) => call.url)).toEqual([PULL, COMPARE]);
    expect(note).toContain('read_file reviews/6.diff');
    expect(note).toContain('read_file reviews/7.diff');
    expect(note).not.toContain('reviews/5');
    expect(note).not.toContain('reviews/8');
  });

  it('follows GitHub’s patch-diff hop for this pull and no other redirect', async () => {
    const cwd = dir();
    const fetchImpl = mockFetch(async (url) => (url === PULL ? redirect(PATCH_PULL) : ok('diff --git a/f b/f\n')));
    const note = await reviewDiffNote([msg(5, 'google', 'https://github.com/zu-dritt/trialog/pull/12')], { cwd, fetchImpl });
    const calls = callsOf(fetchImpl);
    expect(calls.map((call) => call.url)).toEqual([PULL, PATCH_PULL]);
    for (const call of calls) assertNoCredentials(call.init);
    expect(readFileSync(join(cwd, 'reviews', '5.diff'), 'utf8')).toBe('diff --git a/f b/f\n');
    expect(note).toContain('read_file reviews/5.diff');
    expect(note).not.toContain('not-a-token');
    expect(readFileSync(join(cwd, 'reviews', '5.diff'), 'utf8')).not.toContain('not-a-token');
  });

  it('does not follow a redirect to another host, another repo, or a query', async () => {
    const cases = [
      'https://evil.test/zu-dritt/trialog/pull/12.diff',
      'https://patch-diff.githubusercontent.com/raw/other/repo/pull/12.diff',
      'https://github.com/zu-dritt/other/pull/12.diff',
      'https://github.com/zu-dritt/trialog/pull/12.diff?k=query-not-a-credential',
      'https://github.com/zu-dritt/trialog/pull/12.diff#fragment',
      'http://patch-diff.githubusercontent.com/raw/zu-dritt/trialog/pull/12.diff',
    ];
    for (const location of cases) {
      const fetchImpl = mockFetch(async () => redirect(location));
      const note = await reviewDiffNote([msg(6, 'google', 'https://github.com/zu-dritt/trialog/pull/12')], {
        cwd: dir(),
        fetchImpl,
      });
      expect(callsOf(fetchImpl).map((call) => call.url), location).toEqual([PULL]);
      expect(note, location).toContain('not saved');
      expect(note, location).toContain('not this repository\'s public diff');
      expect(note, location).not.toContain('query-not-a-credential');
      expect(note, location).not.toContain('evil.test');
      expect(note, location).not.toContain('fragment');
    }
  });

  it('does not follow a second redirect', async () => {
    const fetchImpl = mockFetch(async (url) => redirect(url === PULL ? PATCH_PULL : 'https://evil.test/again.diff'));
    const note = await reviewDiffNote([msg(6, 'google', 'pull  https://github.com/zu-dritt/trialog/pull/12')], {
      cwd: dir(),
      fetchImpl,
    });
    expect(callsOf(fetchImpl).map((call) => call.url)).toEqual([PULL, PATCH_PULL]);
    expect(note).toContain('redirected again');
    expect(note).not.toContain('evil.test');
  });

  it('skips a diff over the size cap and does not write it', async () => {
    const cwd = dir();
    const fetchImpl = mockFetch(async () => ok('x', 200, { 'content-length': String(REVIEW_DIFF_MAX_BYTES + 1) }));
    const note = await reviewDiffNote([msg(9, 'google', 'https://github.com/zu-dritt/trialog/pull/12')], { cwd, fetchImpl });
    expect(note).toContain('larger than 2 MiB');
    expect(note).not.toContain('read_file');
    expect(() => statSync(join(cwd, 'reviews', '9.diff'))).toThrow();

    const streamed = dir();
    let read = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (read >= REVIEW_DIFF_MAX_BYTES + 10) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(1024);
        read += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const streamFetch = mockFetch(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } }));
    const streamedNote = await reviewDiffNote([msg(10, 'google', 'https://github.com/zu-dritt/trialog/compare/a...b')], {
      cwd: streamed,
      fetchImpl: streamFetch,
    });
    expect(streamedNote).toContain('larger than 2 MiB');
    expect(() => statSync(join(streamed, 'reviews', '10.diff'))).toThrow();
    expect(callsOf(streamFetch)[0]?.url).toBe('https://github.com/zu-dritt/trialog/compare/a...b.diff');
  });

  it('saves a diff that is exactly at the cap', async () => {
    const cwd = dir();
    const body = `${'x'.repeat(REVIEW_DIFF_MAX_BYTES - 1)}y`;
    const fetchImpl = mockFetch(async () => ok(body));
    const note = await reviewDiffNote([msg(11, 'google', 'github.com/zu-dritt/trialog/pull/4')], { cwd, fetchImpl });
    expect(note).toContain('read_file reviews/11.diff');
    expect(statSync(join(cwd, 'reviews', '11.diff')).size).toBe(REVIEW_DIFF_MAX_BYTES);
  });

  it('notes a timeout and a failed fetch without the error text', async () => {
    const timeoutFetch = mockFetch((_url, init) => new Promise<Response>((_resolve, reject) => {
      const fail = () => {
        const error = new Error('https://user:secret@github.com/timed-out');
        error.name = 'TimeoutError';
        reject(error);
      };
      if (init?.signal?.aborted) fail();
      else init?.signal?.addEventListener('abort', fail);
    }));
    const timeoutNote = await reviewDiffNote([msg(12, 'google', 'https://github.com/zu-dritt/trialog/pull/12')], {
      cwd: dir(),
      fetchImpl: timeoutFetch,
      timeoutMs: 20,
    });
    expect(timeoutNote).toContain('timed out');
    expect(timeoutNote).not.toContain('secret');
    expect(timeoutNote).not.toContain('timed-out');

    const failed = mockFetch(async () => {
      throw new Error('connect ECONNREFUSED secret-in-the-error');
    });
    const failedNote = await reviewDiffNote([msg(13, 'google', 'https://github.com/zu-dritt/trialog/pull/12')], {
      cwd: dir(),
      fetchImpl: failed,
    });
    expect(failedNote).toContain('the fetch failed');
    expect(failedNote).not.toContain('secret-in-the-error');
    expect(failedNote).not.toContain('ECONNREFUSED');

    const missing = mockFetch(async () => ok('no such pull', 404));
    const missingNote = await reviewDiffNote([msg(14, 'google', 'https://github.com/zu-dritt/trialog/compare/a...b')], {
      cwd: dir(),
      fetchImpl: missing,
    });
    expect(missingNote).toContain('the server returned 404');
    expect(missingNote).not.toContain('no such pull');
  });

  it('does not save an HTML page', async () => {
    const cwd = dir();
    const fetchImpl = mockFetch(async () => ok('<!DOCTYPE html><title>sign in</title>', 200, { 'content-type': 'text/html' }));
    const note = await reviewDiffNote([msg(15, 'google', 'https://github.com/zu-dritt/trialog/pull/12')], { cwd, fetchImpl });
    expect(note).toContain('not a diff');
    expect(() => statSync(join(cwd, 'reviews', '15.diff'))).toThrow();
  });

  it('writes one file per link and stops after the per-turn cap', async () => {
    const cwd = dir();
    const fetchImpl = mockFetch(async (url) => ok(`body ${url}`));
    const links = [1, 2, 3, 4, 5].map((n) => `https://github.com/zu-dritt/trialog/pull/${n}`).join(' ');
    const note = await reviewDiffNote([msg(16, 'google', links)], { cwd, fetchImpl });
    expect(callsOf(fetchImpl)).toHaveLength(REVIEW_DIFF_MAX_PER_TURN);
    expect(note).toContain('read_file reviews/16.diff');
    expect(note).toContain('read_file reviews/16-4.diff');
    expect(note).not.toContain('reviews/16-5.diff');
    expect(note).toContain(`at most ${REVIEW_DIFF_MAX_PER_TURN}`);
    expect(readFileSync(join(cwd, 'reviews', '16.diff'), 'utf8')).toContain('/pull/1.diff');
  });
});

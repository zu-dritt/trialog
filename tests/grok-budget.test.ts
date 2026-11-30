import { describe, expect, it } from 'vitest';
import { askBudget, budgetUrlAllowed, sharedCapNote } from '../connectors/grok/budget.ts';
import { readBudget } from '../connectors/grok/main.ts';

const KEY = 'budget-key-0123456789';

function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

describe('the shared daily cap (connectors/grok/budget.ts)', () => {
  it('allows only http on 127.0.0.1 with a port', () => {
    expect(budgetUrlAllowed('http://127.0.0.1:4550/budget')).toBe(true);
    expect(budgetUrlAllowed('http://127.0.0.1/budget')).toBe(false);
    expect(budgetUrlAllowed('https://127.0.0.1:4550/budget')).toBe(false);
    expect(budgetUrlAllowed('http://localhost:4550/budget')).toBe(false);
    expect(budgetUrlAllowed('http://espresso.example:4550/budget')).toBe(false);
    expect(budgetUrlAllowed('http://u:p@127.0.0.1:4550/budget')).toBe(false);
    expect(budgetUrlAllowed('not a url')).toBe(false);
  });

  it('reads a yes, a reached cap, and treats everything else as unreachable', async () => {
    const url = 'http://127.0.0.1:4550/budget';
    expect(await askBudget(url, KEY, 'google', fakeFetch(200, { ok: true }))).toEqual({ ok: true });
    expect(await askBudget(url, KEY, 'google', fakeFetch(429, { used: 50, cap: 50 }))).toEqual({ ok: false, reason: 'cap', used: 50, cap: 50 });
    expect(await askBudget(url, KEY, 'google', fakeFetch(200, { ok: 'yes' }))).toEqual({ ok: false, reason: 'unreachable' });
    expect(await askBudget(url, KEY, 'google', fakeFetch(429, {}))).toEqual({ ok: false, reason: 'unreachable' });
    expect(await askBudget(url, KEY, 'google', fakeFetch(500, { ok: true }))).toEqual({ ok: false, reason: 'unreachable' });
    const throwing = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    expect(await askBudget(url, KEY, 'google', throwing)).toEqual({ ok: false, reason: 'unreachable' });
  });

  it('gives up on a slow answer', async () => {
    const hanging = ((_: unknown, init: RequestInit) => new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as typeof fetch;
    expect(await askBudget('http://127.0.0.1:4550/b', KEY, 'google', hanging, 20)).toEqual({ ok: false, reason: 'unreachable' });
  });

  it('sends the seat and the key header', async () => {
    let seen: { body: string; key: string } | null = null;
    const spy = (async (_: string, init: RequestInit) => {
      seen = { body: String(init.body), key: new Headers(init.headers).get('x-budget-key') ?? '' };
      return new Response('{"ok":true}', { status: 200 });
    }) as unknown as typeof fetch;
    await askBudget('http://127.0.0.1:4550/b', KEY, 'google-desk-1', spy);
    expect(seen).toEqual({ body: '{"seat":"google-desk-1"}', key: KEY });
  });

  it('is off without GROK_BUDGET_URL, and needs a loopback URL and a key file with it', () => {
    const read = (path: string) => (path === 'key' ? `${KEY}\n` : 'short');
    expect(readBudget({}, read)).toBeUndefined();
    expect(readBudget({ GROK_BUDGET_URL: 'http://127.0.0.1:4550/b', GROK_BUDGET_KEY_FILE: 'key' }, read)).toEqual({ url: 'http://127.0.0.1:4550/b', key: KEY });
    expect(() => readBudget({ GROK_BUDGET_URL: 'http://127.0.0.1:4550/b' }, read)).toThrow(/GROK_BUDGET_KEY_FILE/);
    expect(() => readBudget({ GROK_BUDGET_URL: 'https://example.com/b', GROK_BUDGET_KEY_FILE: 'key' }, read)).toThrow(/127\.0\.0\.1/);
    expect(() => readBudget({ GROK_BUDGET_URL: 'http://127.0.0.1:4550/b', GROK_BUDGET_KEY_FILE: 'other' }, read)).toThrow(/at least 16/);
    const missing = () => { throw new Error('ENOENT'); };
    expect(() => readBudget({ GROK_BUDGET_URL: 'http://127.0.0.1:4550/b', GROK_BUDGET_KEY_FILE: 'key' }, missing)).toThrow('Could not read GROK_BUDGET_KEY_FILE.');
  });

  it('names the shared cap in the note', () => {
    expect(sharedCapNote(50)).toContain("today's 50 runs");
  });
});

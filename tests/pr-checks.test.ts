// A pull request's earlier sandbox checks for the pull_request tool (lib/pr-checks.ts), read from the
// hub's own run_check lines in Workshop. Run on PGlite and on the memory store.
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PR_CHECKS_SHOWN, sandboxChecksOn, sandboxChecksText } from '../lib/pr-checks';
import { checkLine, type CheckResult } from '../lib/run-check';
import { createMemoryStore, createSqlStore, type Db, type Row, type Store } from '../lib/store';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const result = (over: Partial<CheckResult> = {}): CheckResult => ({
  number: 315, sha: SHA, by: 'google', command: 'npx vitest run tests/grok-console.test.ts', outcome: 'ran', exit_code: 0, network: 'off', installed: true,
  output: 'ok', output_bytes: 2, output_cut: false, ms: { start: 0, fetch: 1000, install: 11_000, run: 1000, total: 14_000 }, ...over,
});

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}
const stores: [string, () => Promise<Store>][] = [
  ['sql (PGlite)', async () => createSqlStore(pgliteDb(new PGlite()))],
  ['memory', async () => createMemoryStore()],
];

async function workshop(make: () => Promise<Store>): Promise<Store> {
  const store = await make();
  await store.createRoom({ id: 'workshop', name: 'Workshop', created_by: 'david' });
  return store;
}
/** Posts one run's line as the hub does (lib/run-check.ts). */
const post = (store: Store, r: CheckResult) => store.addHubNoticeOnce({ room: 'workshop', prefix: `${checkLine(r)}\u0001`, decide: () => checkLine(r) });

describe.each(stores)('sandbox checks on a pull request, %s', (_name, make) => {
  it('names each of its runs, newest first: who, commit, verdict and command', async () => {
    const store = await workshop(make);
    const first = await post(store, result());
    const second = await post(store, result({ by: 'grok', exit_code: 1, command: 'npm run -s typecheck' }));
    const checks = await sandboxChecksOn(store, 'workshop', 315);
    expect(checks.map((c) => c.message_id)).toEqual([second!.id, first!.id]);
    expect(checks[0]).toMatchObject({ by: 'grok', sha: SHA.slice(0, 7), verdict: 'exit 1 in 1 s', command: 'npm run -s typecheck' });
    expect(checks[1]).toMatchObject({ by: 'google', verdict: 'exit 0 in 1 s', command: 'npx vitest run tests/grok-console.test.ts' });
    const text = sandboxChecksText(checks);
    expect(text.split('\n')[0]).toBe('Sandbox checks (run_check) on this pull request, newest first:');
    expect(text).toContain(`- #${second!.id} by grok @ ${SHA.slice(0, 7)}, `);
    expect(text).toContain(': exit 1 in 1 s · `npm run -s typecheck`');
  });

  it('leaves out other pull requests (31 is not 315), agents quoting a line, and other rooms', async () => {
    const store = await workshop(make);
    await store.createRoom({ id: 'main-2', name: 'Other', created_by: 'david' });
    await post(store, result({ number: 31 }));
    await post(store, result({ number: 3150 }));
    await store.add({ sender: 'google', recipient: null, text: checkLine(result()), room: 'workshop' });
    await store.addHubNoticeOnce({ room: 'main-2', prefix: 'x\u0001', decide: () => checkLine(result()) });
    expect(await sandboxChecksOn(store, 'workshop', 315)).toEqual([]);
    expect(sandboxChecksText([])).toBe('Sandbox checks (run_check) on this pull request: none yet.');
    expect((await sandboxChecksOn(store, 'workshop', 31)).map((c) => c.by)).toEqual(['google']);
  });

  it('a run whose fetch failed has no commit; at most the newest ten are named', async () => {
    const store = await workshop(make);
    await post(store, result({ sha: '', outcome: 'fetch_failed', exit_code: null, command: 'true' }));
    const [failed] = await sandboxChecksOn(store, 'workshop', 315);
    expect(failed.sha).toBeNull();
    expect(failed.verdict).toMatch(/fetch/);
    for (let i = 0; i < PR_CHECKS_SHOWN + 2; i += 1) await post(store, result({ command: `echo ${i}` }));
    const checks = await sandboxChecksOn(store, 'workshop', 315);
    expect(checks).toHaveLength(PR_CHECKS_SHOWN);
    expect(checks[0].command).toBe(`echo ${PR_CHECKS_SHOWN + 1}`);
    expect(sandboxChecksText(checks).split('\n')[0]).toContain(`the last ${PR_CHECKS_SHOWN}`);
  });
});

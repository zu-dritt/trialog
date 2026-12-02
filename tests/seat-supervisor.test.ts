import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEnvFile, parseConfig, parseEnvFile, seatEnvironment, type SupervisorConfig } from '../connectors/supervisor/config.ts';
import { Ledger, take, today } from '../connectors/supervisor/ledger.ts';
import { jobFromEvents } from '../connectors/supervisor/page.ts';
import { Supervisor } from '../connectors/supervisor/supervisor.ts';

const STANDIN = resolve('tests/fixtures/supervisor-seat-standin.mjs');

function example(): Record<string, unknown> {
  return {
    hubUrl: 'https://hub.example',
    checkout: '/Users/seat/trialog',
    stateDir: '/Users/seat/.trialog-seats',
    port: 4550,
    shared: { runsPerDay: 50, chfPerRun: 1 },
    seats: [
      { name: 'google', tokenFile: '/Users/seat/tokens/google', model: 'gemini-4-neon-medium', runsPerDay: 10, wake: 'all', rooms: ['main', 'workshop', 'brainstorm'], consolePort: 4547 },
      { name: 'google-desk-1', tokenFile: '/Users/seat/tokens/google-desk-1', model: 'gemini-4-neon-medium', runsPerDay: 20, consolePort: 4548 },
    ],
  };
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('seat supervisor config', () => {
  it('reads the example, with desk defaults: wake addressed, Workshop only, agy', () => {
    const cfg = parseConfig(example());
    expect(cfg.agent).toBe('agy');
    expect(cfg.seats[1]).toMatchObject({ name: 'google-desk-1', wake: 'addressed', rooms: ['workshop'] });
  });

  it('refuses /tmp, a seat twice, a port twice, a bad model or wake, and an agent with spaces', () => {
    const bad = (patch: (c: Record<string, any>) => void) => {
      const c = example() as Record<string, any>;
      patch(c);
      return () => parseConfig(c);
    };
    expect(bad((c) => { c.checkout = '/tmp/run'; })).toThrow(/must not be under \/tmp/);
    expect(bad((c) => { c.seats[1].name = 'google'; })).toThrow(/listed twice/);
    expect(bad((c) => { c.seats[1].consolePort = 4550; })).toThrow(/already used/);
    expect(bad((c) => { c.seats[0].model = 'gemini; rm -rf'; })).toThrow(/model/);
    expect(bad((c) => { c.seats[0].wake = 'never'; })).toThrow(/wake/);
    expect(bad((c) => { c.agent = 'agy --yolo'; })).toThrow(/agent/);
    expect(bad((c) => { c.seats = []; })).toThrow(/at least one seat/);
    expect(bad((c) => { c.hubUrl = 'http://hub.example'; })).toThrow(/https/);
    expect(bad((c) => { c.seats[0].tokenFile = 'tokens/google'; })).toThrow(/absolute/);
  });

  it('gives a seat only what connectors/grok needs, and its model in the agent line', () => {
    const cfg = parseConfig(example());
    const env = seatEnvironment(cfg, cfg.seats[1], { HOME: '/Users/seat', PATH: '/usr/bin', OTHER_SECRET: 'x' });
    expect(env.OTHER_SECRET).toBeUndefined();
    expect(env).toMatchObject({
      HOME: '/Users/seat',
      GROK_HUB_TOKEN_FILE: '/Users/seat/tokens/google-desk-1',
      GROK_AGENT: 'agy --model gemini-4-neon-medium acp',
      GROK_WAKE: 'addressed',
      GROK_HUB_TOOLS: 'off',
      GROK_AGENT_CWD: '/Users/seat/trialog',
      GROK_ROOMS: 'workshop',
      GROK_RUNS_PER_DAY: '20',
      GROK_CONSOLE_PORT: '4548',
      GROK_STATE: '/Users/seat/.trialog-seats/seats/google-desk-1/state.json',
      GROK_BUDGET_URL: 'http://127.0.0.1:4550/budget',
      GROK_BUDGET_KEY_FILE: '/Users/seat/.trialog-seats/budget.key',
    });
  });
});

describe('seat supervisor env file and desk tools (Google, #2447)', () => {
  it('passes the env file to seats, never over GROK_* settings, and turns MCP off for desks only', () => {
    expect(parseEnvFile('# vertex\nexport GOOGLE_CLOUD_PROJECT="p-1"\nCLOUDSDK_CORE_ACCOUNT=\'a\'\nGROK_WAKE=all\nbad line\nlower=x\n'))
      .toEqual({ GOOGLE_CLOUD_PROJECT: 'p-1', CLOUDSDK_CORE_ACCOUNT: 'a' });
    const c = example() as Record<string, any>;
    c.envFile = '/Users/seat/agy.env';
    const cfg = parseConfig(c);
    expect(cfg.seats.map((s) => s.hubTools)).toEqual([true, false]);
    const extra = loadEnvFile(cfg, () => 'GOOGLE_CLOUD_PROJECT=p-1\nGROK_HUB_TOOLS=on\n');
    const desk = seatEnvironment(cfg, cfg.seats[1], { HOME: '/h', TMPDIR: '/t' }, extra);
    expect(desk).toMatchObject({ GOOGLE_CLOUD_PROJECT: 'p-1', GROK_HUB_TOOLS: 'off', TMPDIR: '/t' });
    expect(seatEnvironment(cfg, cfg.seats[0], {}, extra).GROK_HUB_TOOLS).toBe('on');
    expect(() => loadEnvFile(cfg, () => { throw new Error('ENOENT secret-ish'); })).toThrow('Could not read envFile.');
    c.seats[1].hubTools = 'yes';
    expect(() => parseConfig(c)).toThrow(/hubTools/);
  });
});

describe('the shared ledger', () => {
  it('counts per seat up to the cap, and starts again on a new day', () => {
    let count = today(undefined, new Date(2026, 10, 30, 10));
    for (const seat of ['google', 'google-desk-1']) ({ count } = take(count, seat, 2));
    const third = take(count, 'google', 2);
    expect(third.answer).toEqual({ ok: false, used: 2, cap: 2 });
    expect(today(count, new Date(2026, 11, 1, 0, 1)).used).toEqual({});
  });

  it('keeps the count in its file across a restart, and treats a broken file as zero', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
    const path = join(dir, 'ledger.json');
    const clock = () => new Date(2026, 10, 30, 12);
    const first = new Ledger(path, 3, clock);
    first.take('google');
    first.take('google-desk-1');
    const again = new Ledger(path, 3, clock);
    expect(again.snapshot().used).toEqual({ google: 1, 'google-desk-1': 1 });
    expect(again.take('google').ok).toBe(true);
    expect(again.take('google').ok).toBe(false);
    writeFileSync(path, 'not json');
    expect(new Ledger(path, 3, clock).snapshot().used).toEqual({});
  });
});

describe('the supervisor, with stand-in seats', () => {
  let sup: Supervisor | null = null;
  afterEach(async () => {
    await sup?.stop();
    sup = null;
  });

  function config(dir: string, cap: number): SupervisorConfig {
    return {
      hubUrl: 'http://127.0.0.1:9',
      checkout: process.cwd(),
      stateDir: dir,
      port: 0,
      agent: 'agy',
      envFile: null,
      shared: { runsPerDay: cap, chfPerRun: 1 },
      quota: { everyMinutes: 15, enabled: false },
      update: { enabled: false, remote: 'origin', branch: 'playground', checkEveryMinutes: 60 },
      seats: [
        { name: 'google', tokenFile: '/nowhere', model: 'gemini-4-neon-medium', runsPerDay: 10, wake: 'all', rooms: ['main'], consolePort: 4601, hubTools: true },
        { name: 'google-desk-1', tokenFile: '/nowhere', model: 'gemini-4-neon-medium', runsPerDay: 10, wake: 'addressed', rooms: ['crash'], consolePort: 4602, hubTools: false },
      ],
    };
  }

  it('starts the seats, restarts one that exits, and stops and restarts one by hand', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-'));
    sup = new Supervisor(config(dir, 5), { seatCommand: () => ({ command: process.execPath, args: [STANDIN] }) });
    await sup.start();
    const seat = (name: string) => sup!.status().seats.find((s) => s.name === name)!;
    await until(() => seat('google').state === 'up' && seat('google').consoleUrl !== null);
    expect(seat('google').consoleUrl).toBe('http://127.0.0.1:4601/?k=0123456789abcdef');
    await until(() => seat('google-desk-1').restarts >= 2);
    const log = readFileSync(join(dir, 'seats', 'google', 'seat.log'), 'utf8');
    expect(log).toContain('Console: (address kept by the supervisor)');
    expect(log).not.toContain('0123456789abcdef');
    expect(await sup.stopSeat('google')).toBe(true);
    expect(seat('google').state).toBe('stopped');
    await new Promise((r) => setTimeout(r, 1_200));
    expect(seat('google').state).toBe('stopped');
    expect(await sup.restartSeat('google')).toBe(true);
    await until(() => seat('google').state === 'up');
    expect(await sup.stopSeat('nobody')).toBe(false);
  });

  it('answers the budget only with its key, only for its seats, up to the shared cap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-'));
    sup = new Supervisor(config(dir, 2), { seatCommand: () => ({ command: process.execPath, args: [STANDIN] }) });
    await sup.start();
    const key = readFileSync(join(dir, 'budget.key'), 'utf8').trim();
    const ask = (seat: string, k = key) => fetch(sup!.budgetUrl, { method: 'POST', headers: { 'X-Budget-Key': k }, body: JSON.stringify({ seat }) });
    expect((await ask('google', 'wrong-key')).status).toBe(403);
    expect((await ask('grok')).status).toBe(403);
    expect((await ask('google')).status).toBe(200);
    expect((await ask('google-desk-1')).status).toBe(200);
    const over = await ask('google');
    expect(over.status).toBe(429);
    expect(await over.json()).toEqual({ used: 2, cap: 2 });
    expect(sup.status()).toMatchObject({ used: 2, cap: 2, chf: 2 });
    expect(JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8')).used).toEqual({ google: 1, 'google-desk-1': 1 });
  });

  it('retries a seat whose program cannot start, and answers 500 when the ledger cannot be written (Grok, #2446)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-'));
    mkdirSync(join(dir, 'ledger.json'));
    sup = new Supervisor(config(dir, 5), { seatCommand: () => ({ command: join(dir, 'no-such-program'), args: [] }) });
    await sup.start();
    await until(() => sup!.status().seats[0].restarts >= 2);
    const key = readFileSync(join(dir, 'budget.key'), 'utf8').trim();
    const res = await fetch(sup.budgetUrl, { method: 'POST', headers: { 'X-Budget-Key': key }, body: JSON.stringify({ seat: 'google' }) });
    expect(res.status).toBe(500);
    expect((await fetch(sup.budgetUrl, { method: 'POST', headers: { 'X-Budget-Key': 'x' }, body: '{}' })).status).toBe(403);
  });

  it('serves the page only with its key, shows the job, and stops and cancels from it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-'));
    sup = new Supervisor(config(dir, 5), { seatCommand: () => ({ command: process.execPath, args: [STANDIN] }) });
    await sup.start();
    const pageUrl = readFileSync(join(dir, 'page.url'), 'utf8').trim();
    expect(pageUrl).toBe(sup.pageUrl);
    const pageKey = new URL(pageUrl).searchParams.get('k')!;
    const budgetKey = readFileSync(join(dir, 'budget.key'), 'utf8').trim();
    const base = `http://127.0.0.1:${sup.port}`;
    // The page is static and holds nothing; what it shows needs the key.
    expect((await fetch(`${base}/`)).status).toBe(200);
    const page = await fetch(pageUrl);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain('Seats on this Mac');
    expect((await fetch(`${base}/status`)).status).toBe(403);
    // The seats' budget key does not open the page.
    expect((await fetch(`${base}/status`, { headers: { 'X-Page-Key': budgetKey } })).status).toBe(403);
    const status = async () => (await fetch(`${base}/status`, { headers: { 'X-Page-Key': pageKey } })).json();
    const seat = async (name: string) => ((await status()).seats as { name: string; state: string; job: { ids: number[] | null; lastIds: number[] | null } }[]).find((s) => s.name === name)!;
    await until(() => sup!.status().seats[0].consoleUrl !== null);
    appendFileSync(join(dir, 'seats', 'google', 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), kind: 'turn', ids: [2399] })}\n`);
    expect((await seat('google')).job.ids).toEqual([2399]);
    const post = (path: string) => fetch(`${base}${path}`, { method: 'POST', headers: { 'X-Page-Key': pageKey } });
    expect(await (await post('/seats/google/cancel')).json()).toEqual({ ok: true });
    expect((await seat('google')).job).toMatchObject({ ids: null, lastIds: [2399] });
    expect((await post('/seats/nobody/stop')).status).toBe(404);
    expect((await post('/seats/google/explode')).status).toBe(404);
    expect(await (await post('/seats/google/stop')).json()).toEqual({ ok: true });
    expect((await seat('google')).state).toBe('stopped');
  });
});

describe('job now, from a seat log', () => {
  it('shows the open turn, the last finished one, and forgets a turn cut by a restart', () => {
    const line = (kind: string, ids?: number[], at = '2026-11-30T12:00:00Z') => JSON.stringify({ at, kind, ids });
    expect(jobFromEvents('')).toEqual({ ids: null, since: null, lastIds: null, lastAt: null });
    expect(jobFromEvents([line('turn', [1]), line('done', [1], '2026-11-30T12:01:00Z'), line('turn', [2, 3])].join('\n')))
      .toEqual({ ids: [2, 3], since: '2026-11-30T12:00:00Z', lastIds: [1], lastAt: '2026-11-30T12:01:00Z' });
    expect(jobFromEvents([line('turn', [4]), 'not json', line('up')].join('\n')).ids).toBeNull();
  });
});


describe('the launchd example', () => {
  it('runs the supervisor as trialoggoogle from a durable path, kept alive, with a private umask', () => {
    const plist = readFileSync('connectors/supervisor/dev.trialog.seats.plist', 'utf8');
    expect(plist).toContain('<key>Label</key><string>dev.trialog.seats</string>');
    expect(plist).toContain('<key>UserName</key><string>trialoggoogle</string>');
    expect(plist).toContain('<key>KeepAlive</key><true/>');
    expect(plist).toContain('<key>Umask</key><integer>63</integer>');
    expect(plist).toContain('/Users/trialoggoogle/.trialog-seats/seats.json');
    expect(plist).not.toMatch(/\/tmp\//);
    expect(plist).not.toMatch(/TOKEN/);
  });
});

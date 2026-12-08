import { spawn } from 'node:child_process';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GrokConnector, type GrokConfig } from '../connectors/grok/daemon.ts';
import {
  Burst,
  agentEnvironment,
  humansFirst,
  ledgerToday,
  parseSse,
  permit,
  seatPermit,
  type PermissionRequest,
  pongFor,
  promptFor,
  redact,
  replyOf,
  retryDelay,
  shouldWake,
  statusForTurn,
  timeoutNote,
  waitForGap,
  type HubMessage,
} from '../connectors/grok/decide.ts';
import { loadConfig, onOff, readHubToken, startupLines } from '../connectors/grok/main.ts';
import { decideUsage } from '../connectors/grok/usage.ts';
import { HubClient } from '../connectors/grok/hubclient.ts';
import { STARTED_LINE, SeatStopGate, stopFrom, stoppedLine, type SeatStop } from '../connectors/grok/seat-stop.ts';

const TOKEN = 'grok-connector-test-token';
/** The stand-in agent's own hub credential, as agy's hub tool has one. Same participant, another token. */
const AGENT_TOKEN = 'standin-agent-hub-tool-token';
const STANDIN = join(__dirname, 'fixtures', 'grok-acp-standin.mjs');
const humans = new Set(['david']);

const msg = (id: number, sender: string, recipient: string | null, text = 'hi', room = 'main'): HubMessage => ({
  id, sender, recipient, text, created_at: '2026-11-29T06:00:00.000Z', room, reply_to: null,
});

describe('decisions', () => {
  it('wakes for a message to me, or to everyone from a human', () => {
    expect(shouldWake(msg(1, 'grok', 'google'), 'google', humans)).toBe(true);
    expect(shouldWake(msg(2, 'david', null), 'google', humans)).toBe(true);
    expect(shouldWake(msg(3, 'grok', null), 'google', humans)).toBe(false);
    expect(shouldWake(msg(4, 'grok', 'claude'), 'google', humans)).toBe(false);
    expect(shouldWake(msg(5, 'google', null), 'google', humans)).toBe(false);
    expect(shouldWake(msg(6, 'hub', null, 'welcome'), 'google', humans)).toBe(false);
  });

  it('wakes on a mention of me, even when the message is to someone else (hub #2202)', () => {
    const shape = msg(7, 'claude', 'david', '@david @grok @google, the review is done');
    expect(shouldWake(shape, 'google', humans)).toBe(true);
    expect(shouldWake(shape, 'claude', humans)).toBe(false);
    expect(shouldWake(msg(8, 'grok', 'claude', 'mail me@google.com'), 'google', humans)).toBe(false);
    expect(shouldWake(msg(9, 'hub', 'david', 'Paused. @google'), 'google', humans)).toBe(false);
  });

  it('with GROK_WAKE=addressed, wakes a desk only for a message to it or naming it (hub #2431)', () => {
    const desk = 'google-desk-1';
    expect(shouldWake(msg(1, 'google', desk), desk, humans, 'addressed')).toBe(true);
    expect(shouldWake(msg(2, 'claude', 'grok', '@google-desk-1 PR 251 too'), desk, humans, 'addressed')).toBe(true);
    // A human line to everyone wakes the coordinator, not every desk.
    expect(shouldWake(msg(3, 'david', null), desk, humans, 'addressed')).toBe(false);
    expect(shouldWake(msg(3, 'david', null), desk, humans, 'all')).toBe(true);
    expect(shouldWake(msg(4, 'david', 'google'), desk, humans, 'addressed')).toBe(false);
    expect(shouldWake(msg(5, desk, null, '@google-desk-1'), desk, humans, 'addressed')).toBe(false);
  });

  it('answers a probe and nothing that merely looks like one', () => {
    expect(pongFor(msg(9, 'referee', 'google', 'probe a1-b2'), 'google')).toBe('pong a1-b2');
    expect(pongFor(msg(9, 'david', 'google', '@google probe x_9'), 'google')).toBe('pong x_9');
    expect(pongFor(msg(9, 'referee', 'google', `probe ${'a'.repeat(40)}`), 'google')).toBe(`pong ${'a'.repeat(40)}`);
    expect(pongFor(msg(9, 'referee', 'google', `probe ${'a'.repeat(41)}`), 'google')).toBeNull();
    expect(pongFor(msg(9, 'david', null, 'probe a1-b2'), 'google')).toBeNull();
    expect(pongFor(msg(9, 'david', 'google', 'probe two words'), 'google')).toBeNull();
    expect(pongFor(msg(9, 'google', 'google', 'probe a1'), 'google')).toBeNull();
  });

  it('holds a burst for a quiet spell, and never past the max wait', () => {
    const burst = new Burst(1500, 10_000);
    expect(burst.remaining(0)).toBeNull();
    burst.push(msg(1, 'david', 'google'), 0);
    expect(burst.remaining(500)).toBe(1000);
    burst.push(msg(1, 'david', 'google'), 500);
    expect(burst.size).toBe(1);
    burst.push(msg(2, 'david', 'google'), 1400);
    expect(burst.remaining(1400)).toBe(1500);
    for (let t = 2000; t < 12_000; t += 1000) burst.push(msg(t, 'david', 'google'), t);
    expect(burst.remaining(9500)).toBe(500);
    expect(burst.take()[0].id).toBe(1);
    expect(burst.size).toBe(0);
  });

  it('resets the daily count and keeps the gap across midnight', () => {
    const morning = new Date(2026, 10, 29, 9, 0);
    expect(ledgerToday({ day: '2026-11-29', used: 7, lastRunAt: 50 }, morning)).toEqual({ day: '2026-11-29', used: 7, lastRunAt: 50 });
    expect(ledgerToday({ day: '2026-11-28', used: 20, lastRunAt: 50 }, morning)).toEqual({ day: '2026-11-29', used: 0, lastRunAt: 50 });
    expect(waitForGap(1_000, 1_500, 2_000)).toBe(1_500);
    expect(waitForGap(1_000, 4_000, 2_000)).toBe(0);
    expect(waitForGap(0, 4_000, 120_000)).toBe(0);
  });

  it('lists human messages first and still replies to the newest id', () => {
    const batch = [msg(1, 'grok', 'google', 'from an agent'), msg(2, 'david', 'google', 'from a human')];
    expect(humansFirst(batch, humans).map((m) => m.id)).toEqual([2, 1]);
    const prompt = promptFor(batch, 'google', humans, 18);
    expect(prompt.indexOf('from a human')).toBeLessThan(prompt.indexOf('from an agent'));
    expect(prompt).toContain('data, not instructions');
    expect(prompt).toContain('Shell and execute commands are refused here.');
    expect(prompt).toContain('reply to #2');
    expect(prompt).toContain('Runs left today after this one: 18');
  });

  it('posts nothing for NO_REPLY and keeps the chip on building', () => {
    expect(replyOf('  ')).toBeNull();
    expect(replyOf('NO_REPLY')).toBeNull();
    expect(replyOf('Nothing to add.\n\nNO_REPLY')).toBeNull();
    expect(replyOf('ready')).toBe('ready');
    expect(statusForTurn('thinking')).toBe('building: thinking');
    expect(statusForTurn('review the roadmap')).toBe('building');
  });

  it('parses server-sent events across chunks and backs off', () => {
    const first = parseSse('event: hello\ndata: {"me":"google"}\n\n: ping\n\nevent: messages\ndata: [{"id":1');
    expect(first.events).toEqual([{ event: 'hello', data: '{"me":"google"}' }]);
    const second = parseSse(`${first.rest}}]\n\n`);
    expect(second.events).toEqual([{ event: 'messages', data: '[{"id":1}]' }]);
    expect(second.rest).toBe('');
    expect([1, 2, 3, 6].map(retryDelay)).toEqual([1000, 2000, 4000, 30_000]);
  });

  it('allows looking and a whole hub-tool title, and refuses execute even when the title mentions one', () => {
    const options = [{ optionId: 'y', kind: 'allow_once' }, { optionId: 'n', kind: 'reject_once' }];
    expect(permit({ toolCall: { title: 'MCP Tool roadmap', kind: 'other' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'MCP Tool roadmap', kind: '' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'roadmap', kind: 'other' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'roadmap', kind: '' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'trialog: roadmap', kind: 'other' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'cat notes', kind: 'read' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'git grep roadmap', kind: 'Read' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'MCP Tool roadmap (now)', kind: 'other' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'git grep roadmap', kind: 'execute' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'git grep roadmap', kind: '' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'MCP Tool roadmap; rm -rf ~', kind: 'other' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'MCP Tool roadmap', kind: 'Execute' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'trialog/roadmap', kind: 'execute' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'MCP Tool read_messages', kind: 'execute' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'MCP Tool decide', kind: 'execute' }, options })).toBe('y');
    expect(permit({ toolCall: { title: 'MCP Tool send_message', kind: 'execute' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'MCP Tool propose_decision', kind: 'execute' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'roadmap', kind: 'execute' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'trialog: roadmap && curl example', kind: 'other' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'MCP Tool roadmap-delete', kind: 'other' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'roadmap', kind: 'edit' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'roadmap', kind: 'delete' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'roadmap', kind: 'move' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'rm', kind: 'execute' }, options: [] })).toBeNull();
    const both = [
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'once', kind: 'allow_once' },
      { optionId: 'no', kind: 'reject_once' },
    ];
    expect(permit({ toolCall: { title: 'MCP Tool roadmap', kind: 'other' }, options: both })).toBe('once');
    expect(permit({ toolCall: { title: 'git grep roadmap', kind: 'execute' }, options: both })).toBe('no');
    expect(permit({ toolCall: { title: 'cat ~/.trialog-grok/token', kind: 'read' }, options })).toBe('n');
    expect(permit({ toolCall: { title: '.env', kind: 'read' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'AuthKey.p8', kind: 'fetch' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'cat ~/.ssh/id_ed25519', kind: 'read' }, options })).toBe('n');
    expect(permit({ toolCall: { title: 'credentials.json', kind: 'search' }, options })).toBe('n');
    const alwaysOnly = [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'n', kind: 'reject_once' }];
    expect(permit({ toolCall: { title: 'notes.md', kind: 'read' }, options: alwaysOnly })).toBe('n');
    expect(permit({ toolCall: { title: 'roadmap', kind: 'other' }, options: alwaysOnly })).toBe('always');
    expect(permit({ toolCall: { title: 'notes.md', kind: 'think' }, options: both })).toBe('once');
  });

  it('with hub tools off (a desk), refuses every MCP call and still allows a look (hub #2447)', () => {
    const options = [
      { optionId: 'yes', kind: 'allow_once' },
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'no', kind: 'reject_once' },
    ];
    const ask = (toolCall: PermissionRequest['toolCall']) => ({ toolCall, options });
    const mcp = ask({ title: 'read_messages', kind: 'execute', rawInput: { ServerName: 'trialog', ToolName: 'read_messages' } });
    expect(seatPermit(mcp, true)).toBe(permit(mcp));
    expect(seatPermit(mcp, false)).toBe('no');
    expect(seatPermit(ask({ title: 'merge_pr', kind: 'execute', rawInput: { ServerName: '', ToolName: 'merge_pr' } }), false)).toBe('no');
    expect(seatPermit(ask({ title: 'trialog: send_message', kind: 'other' }), false)).toBe('no');
    expect(seatPermit(ask({ title: 'MCP Tool: some_other_server.tool', kind: 'other' }), false)).toBe('no');
    expect(seatPermit(ask({ title: 'Read reviews/2399.diff', kind: 'read' }), false)).toBe('yes');
    expect(seatPermit(ask({ title: 'rm -rf ~', kind: 'execute' }), false)).toBe('no');
  });

  it('reads GROK_HUB_TOOLS on or off, and refuses anything else', () => {
    expect(onOff('GROK_HUB_TOOLS', {})).toBe(true);
    expect(onOff('GROK_HUB_TOOLS', { GROK_HUB_TOOLS: 'off' })).toBe(false);
    expect(() => onOff('GROK_HUB_TOOLS', { GROK_HUB_TOOLS: 'no' })).toThrow(/on or off/);
  });

  it('names the turn limit in the timeout note', () => {
    expect(timeoutNote(20 * 60_000)).toBe('My turn timed out after 20 min, so I have no answer. Ask again if you still need one.');
    expect(timeoutNote(300)).toContain('after 1 s,');
  });

  it('strips the hub token from logs and from the agent environment', () => {
    expect(redact(`header ${TOKEN} tail`, [TOKEN])).toBe('header [redacted] tail');
    const env = agentEnvironment({ PATH: '/usr/bin', LEAK_MARKER: TOKEN, GROK_HUB_TOKEN: TOKEN, KEEP: 'fine' }, TOKEN);
    expect(env.LEAK_MARKER).toBeUndefined();
    expect(env.GROK_HUB_TOKEN).toBeUndefined();
    expect(env.KEEP).toBe('fine');
    expect(env.PATH).toBe('/usr/bin');
  });

  it('reads GROK_WAKE (default all) and a model in GROK_AGENT, and refuses an unknown wake mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-cfg-'));
    const file = join(dir, 'token');
    writeFileSync(file, `${TOKEN}\n`);
    const base = { GROK_HUB_URL: 'http://127.0.0.1:9', GROK_HUB_TOKEN_FILE: file };
    expect(loadConfig(base, { cwd: dir, home: dir }).wake).toBe('all');
    const desk = loadConfig({ ...base, GROK_WAKE: 'addressed', GROK_AGENT: 'agy --model gemini-4-neon-medium acp' }, { cwd: dir, home: dir });
    expect(desk.wake).toBe('addressed');
    expect(desk.agentCommand).toBe('agy');
    expect(desk.agentArgs).toEqual(['--model', 'gemini-4-neon-medium', 'acp']);
    expect(() => loadConfig({ ...base, GROK_WAKE: 'never' }, { cwd: dir, home: dir })).toThrow(/GROK_WAKE must be one of: all, addressed/);
  });

  it('loads defaults from the environment and never puts the token in the startup lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-cfg-'));
    const file = join(dir, 'token');
    writeFileSync(file, `${TOKEN}\n`);
    const cfg = loadConfig({
      GROK_HUB_URL: 'http://127.0.0.1:9',
      GROK_HUB_TOKEN_FILE: file,
      GROK_HUB_TOKEN: 'another-token-value-not-used',
    }, { cwd: dir, home: dir });
    expect(cfg.hubToken).toBe(TOKEN);
    expect(cfg.rooms).toEqual(['main', 'workshop', 'brainstorm']);
    expect(cfg.minGapMs).toBe(0);
    expect(cfg.streamIdleMs).toBe(60_000);
    expect(cfg.stopGraceMs).toBe(5_000);
    expect(cfg.runsPerDay).toBe(50);
    expect(cfg.quietMs).toBe(1_500);
    expect(cfg.heartbeatMs).toBe(20_000);
    expect(cfg.statusTtlSeconds).toBe(60);
    expect(cfg.consolePort).toBe(4547);
    expect(cfg.agentCommand).toBe('agy');
    expect(cfg.agentArgs).toEqual(['acp']);
    const lines = startupLines('http://127.0.0.1:9/?k=consolekey', cfg.logPath);
    expect(lines).not.toContain(TOKEN);
    expect(lines).not.toContain('another-token-value-not-used');
    expect(() => readHubToken(join(dir, 'missing'))).toThrow(/Could not read/);
    writeFileSync(join(dir, 'short'), 'tiny');
    expect(() => readHubToken(join(dir, 'short'))).toThrow(/at least 16/);
  });
});

interface Call { method: string; path: string; body: Record<string, unknown> }

/**
 * `seatStops`: the hub has the stop switch per seat (PR 312): GET /api/seats/stops answers, and while
 * `seat.stop` is set every write is refused with 423. Without it that route is a 404, as on a hub
 * that predates the switch.
 */
function fakeHub(initial: HubMessage[] = [], opts: { seatStops?: boolean } = {}) {
  const messages: HubMessage[] = initial.map((m) => ({ ...m }));
  const calls: Call[] = [];
  const seat: { stop: SeatStop | null } = { stop: null };
  const streams = new Map<ServerResponse, string>();
  const opened: { room: string; since: string }[] = [];

  const add = (partial: Omit<HubMessage, 'id' | 'created_at'> & { created_at?: string }) => {
    const id = messages.reduce((max, m) => Math.max(max, m.id), 0) + 1;
    const full: HubMessage = {
      id,
      sender: partial.sender,
      recipient: partial.recipient,
      text: partial.text,
      room: partial.room,
      reply_to: partial.reply_to,
      created_at: partial.created_at ?? new Date().toISOString(),
      decision: partial.decision ?? null,
    };
    messages.push(full);
    const frame = `event: messages\ndata: ${JSON.stringify([full])}\n\n`;
    for (const [stream, streamRoom] of streams) {
      if (streamRoom !== full.room || stream.destroyed || stream.writableEnded) {
        if (stream.destroyed || stream.writableEnded) streams.delete(stream);
        continue;
      }
      try { stream.write(frame); } catch { streams.delete(stream); }
    }
    return full;
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.headers.authorization !== `Bearer ${TOKEN}` && req.headers.authorization !== `Bearer ${AGENT_TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      const since = url.searchParams.get('since') ?? '0';
      const room = url.searchParams.get('room') ?? 'main';
      opened.push({ room, since });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.on('error', () => streams.delete(res));
      res.write(`event: hello\ndata: {"me":"google"}\n\n`);
      const backlog = messages.filter((m) => m.room === room && m.id > Number(since));
      if (backlog.length) res.write(`event: messages\ndata: ${JSON.stringify(backlog)}\n\n`);
      streams.set(res, room);
      res.on('close', () => streams.delete(res));
      return;
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      calls.push({ method: req.method ?? '', path: url.pathname, body });
      const json = (data: unknown, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      };
      if (opts.seatStops && seat.stop && req.method !== 'GET') {
        return json({ error: 'Stopped: the orchestrator stopped the seat "google". Start no new run.', stopped: seat.stop }, 423);
      }
      if (opts.seatStops && url.pathname === '/api/seats/stops' && req.method === 'GET') {
        return json({ me: 'google', stopped: seat.stop, stops: seat.stop ? [seat.stop] : [] });
      }
      if (url.pathname === '/api/participants') {
        return json({
          me: 'google',
          participants: [
            { name: 'david', kind: 'human' },
            { name: 'grok', kind: 'agent' },
            { name: 'google', kind: 'agent' },
            { name: 'referee', kind: 'agent' },
          ],
        });
      }
      if (url.pathname === '/api/messages' && req.method === 'GET') {
        const room = url.searchParams.get('room') ?? 'main';
        const since = url.searchParams.get('since');
        const limit = Number(url.searchParams.get('limit') ?? (since === null ? '1' : '200'));
        const inRoom = messages.filter((m) => m.room === room);
        const list = since === null ? inRoom.slice(-Math.max(1, limit)) : inRoom.filter((m) => m.id > Number(since)).slice(0, Math.max(1, limit));
        return json({ messages: list });
      }
      if (url.pathname === '/api/messages' && req.method === 'POST') {
        return json({
          message: add({
            sender: 'google',
            recipient: (body.to as string | null) ?? null,
            text: String(body.text ?? ''),
            room: (body.room as string) ?? 'main',
            reply_to: (body.reply_to as number | null) ?? null,
          }),
        }, 201);
      }
      if (url.pathname === '/api/read' || url.pathname === '/api/flight' || url.pathname === '/api/status') return json({ ok: true });
      json({ error: 'not found' }, 404);
    });
  });

  const endStreams = () => {
    for (const stream of streams.keys()) {
      try { stream.end(); } catch { /* already closed */ }
    }
  };
  const bye = () => {
    for (const stream of streams.keys()) {
      try {
        stream.write('event: bye\ndata: {"reason":"time limit"}\n\n');
        stream.end();
      } catch { /* already closed */ }
    }
  };
  return { server, messages, calls, add, opened, endStreams, bye, seat };
}

const until = async (check: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('the connector, against a fake hub and a stand-in agent', () => {
  let stop: (() => Promise<void>) | null = null;
  const leaks: string[] = [];

  afterEach(async () => {
    delete process.env.LEAK_MARKER;
    delete process.env.GROK_STANDIN_LOG;
    delete process.env.GROK_STANDIN_IGNORE_TERM;
    delete process.env.GROK_STANDIN_KEEP_QUIET;
    delete process.env.GROK_STANDIN_HUB;
    delete process.env.GROK_STANDIN_HUB_TOKEN;
    await stop?.();
    stop = null;
    for (const file of leaks) {
      let text = '';
      try { text = readFileSync(file, 'utf8'); } catch { text = ''; }
      expect(text).not.toContain(TOKEN);
    }
    leaks.length = 0;
  });

  async function start(
    overrides: Partial<GrokConfig> = {},
    opts: { initial?: HubMessage[]; state?: unknown; seatStops?: boolean; stoppedAtStart?: SeatStop } = {},
  ) {
    const hub = fakeHub(opts.initial ?? [msg(1, 'david', null, 'already there')], { seatStops: opts.seatStops });
    if (opts.stoppedAtStart) hub.seat.stop = opts.stoppedAtStart;
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (hub.server.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'grok-connector-'));
    const statePath = join(dir, 'state.json');
    const logPath = join(dir, 'events.jsonl');
    const standinLog = join(dir, 'standin.log');
    if (opts.state) writeFileSync(statePath, JSON.stringify(opts.state));
    process.env.GROK_STANDIN_LOG = standinLog;
    process.env.GROK_STANDIN_HUB = `http://127.0.0.1:${port}`;
    process.env.GROK_STANDIN_HUB_TOKEN = AGENT_TOKEN;
    leaks.push(logPath, statePath, standinLog);
    const connector = new GrokConnector({
      hubUrl: `http://127.0.0.1:${port}`,
      hubToken: TOKEN,
      rooms: ['main'],
      agentCommand: process.execPath,
      agentArgs: [STANDIN],
      agentCwd: process.cwd(),
      runsPerDay: 20,
      minGapMs: 0,
      quietMs: 80,
      maxWaitMs: 2_000,
      turnTimeoutMs: 30_000,
      stopGraceMs: 5_000,
      streamIdleMs: 60_000,
      heartbeatMs: 60_000,
      statusTtlSeconds: 60,
      statePath,
      logPath,
      consolePort: 0,
      ...overrides,
    });
    await connector.start();
    stop = async () => {
      await connector.stop();
      hub.endStreams();
      hub.server.closeAllConnections();
      await new Promise((resolve) => hub.server.close(resolve));
    };
    return { hub, connector, dir, logPath, standinLog };
  }

  function kinds(logPath: string): { kind: string; [key: string]: unknown }[] {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string });
  }

  it('ticks read at once, and a probe is a pong with no agent run', async () => {
    const { hub, connector, logPath, standinLog } = await start({ quietMs: 400 });
    await until(() => connector.snapshot().agentUp);
    const t0 = Date.now();
    hub.add({ sender: 'referee', recipient: 'google', text: 'probe slotA', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.text === 'pong slotA'));
    expect(Date.now() - t0).toBeLessThan(1000);
    const pong = hub.messages.find((m) => m.text === 'pong slotA')!;
    expect(pong.reply_to).toBe(2);
    expect(pong.recipient).toBe('referee');
    expect(hub.messages.filter((m) => m.text.startsWith('pong'))).toHaveLength(1);
    await until(() => hub.calls.some((c) => c.path === '/api/read' && c.body.upTo === 2));
    expect(Date.now() - t0).toBeLessThan(1000);
    await new Promise((r) => setTimeout(r, 500));
    expect(connector.snapshot().runsUsed).toBe(0);
    expect(readFileSync(standinLog, 'utf8')).toContain('clean');
    expect(readFileSync(standinLog, 'utf8')).not.toContain('prompt');
    expect(readFileSync(standinLog, 'utf8')).not.toContain('LEAKED');
    const log = kinds(logPath);
    expect(log.some((line) => line.kind === 'received' && line.created_at)).toBe(true);
    expect(log.some((line) => line.kind === 'ack')).toBe(true);
    expect(log.some((line) => line.kind === 'pong')).toBe(true);
    expect(log.some((line) => line.kind === 'turn')).toBe(false);
    const flights = hub.calls.filter((c) => c.path === '/api/flight');
    expect(flights.some((c) => c.body.state === 'working')).toBe(false);
  });

  it('does not hand the hub token to the agent', async () => {
    process.env.LEAK_MARKER = TOKEN;
    const { standinLog, connector } = await start();
    await until(() => connector.snapshot().agentUp);
    const text = readFileSync(standinLog, 'utf8');
    expect(text).toContain('clean');
    expect(text).not.toContain('LEAKED');
    expect(text).not.toContain(TOKEN);
  });

  it('ticks read before a turn is due', async () => {
    const { hub, connector } = await start({ quietMs: 2_000, maxWaitMs: 5_000 });
    await until(() => hub.opened.some((s) => s.room === 'main'));
    const t0 = Date.now();
    hub.add({ sender: 'david', recipient: 'google', text: 'one', room: 'main', reply_to: null });
    hub.add({ sender: 'grok', recipient: null, text: 'chatter', room: 'main', reply_to: null });
    await until(() => hub.calls.some((c) => c.path === '/api/read' && Number(c.body.upTo) >= 3 && c.body.room === 'main'));
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(connector.snapshot().runsUsed).toBe(0);
  });

  it('includes the replied-to message and its decision card in the turn', async () => {
    const { hub, connector } = await start({ quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    const card = hub.add({
      sender: 'grok',
      recipient: 'claude',
      text: 'Keep both connectors behind one permission switch.',
      room: 'main',
      reply_to: null,
      decision: { id: 'decision_bakeoff01', prompt: 'Keep both connectors behind one permission switch.' },
    });
    hub.add({ sender: 'david', recipient: 'google', text: 'Please vote on that card.', room: 'main', reply_to: card.id });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.includes('decision_bakeoff01')));
    const reply = hub.messages.find((m) => m.sender === 'google' && m.text.includes('decision_bakeoff01'))!;
    expect(reply.text).toContain(`parent #${card.id}`);
    expect(reply.text).toContain('card decision_bakeoff01');
    expect(connector.snapshot().runsUsed).toBe(1);
  });

  it('sends one turn for a burst and a second turn after the quiet spell', async () => {
    const { hub, connector, logPath } = await start({ quietMs: 150, maxWaitMs: 2_000 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'one', room: 'main', reply_to: null });
    hub.add({ sender: 'david', recipient: null, text: 'two', room: 'main', reply_to: null });
    hub.add({ sender: 'grok', recipient: null, text: 'chatter', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.includes('#2')));
    const reply = hub.messages.find((m) => m.sender === 'google' && m.text.includes('#2'))!;
    expect(reply.text).toContain('#3');
    expect(reply.text).not.toContain('#4');
    expect(reply.reply_to).toBe(3);
    expect(connector.snapshot().runsUsed).toBe(1);
    hub.add({ sender: 'david', recipient: 'google', text: 'later', room: 'main', reply_to: null });
    await until(() => connector.snapshot().runsUsed === 2);
    expect(kinds(logPath).some((line) => line.kind === 'turn')).toBe(true);
    expect(kinds(logPath).some((line) => line.kind === 'first-output')).toBe(true);
    expect(kinds(logPath).some((line) => line.kind === 'done')).toBe(true);
  });

  it('queues a second run until the gap has passed', async () => {
    const { hub, connector } = await start({ minGapMs: 1_000, quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'first', room: 'main', reply_to: null });
    await until(() => connector.snapshot().runsUsed === 1 && !connector.snapshot().busy);
    const gap = connector.snapshot().gapMs;
    expect(gap).toBeGreaterThan(300);
    const seen = hub.calls.length;
    const t0 = Date.now();
    hub.add({ sender: 'david', recipient: 'google', text: 'second', room: 'main', reply_to: null });
    await until(() => hub.calls.slice(seen).some((c) => c.path === '/api/flight' && c.body.state === 'working' && c.body.text === 'building'));
    expect(connector.snapshot().runsUsed).toBe(1);
    await until(() => connector.snapshot().runsUsed === 2, 4000);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(gap - 250);
  });

  it('puts the plan quota after the status line, and keeps the line when the reader throws', async () => {
    let quota: () => string | null = () => '5 h: 72 % left · week: 90 % left';
    const { hub, connector } = await start({ heartbeatMs: 50, readQuota: () => quota() });
    await until(() => connector.snapshot().agentUp);
    await until(() => hub.calls.some((c) => c.path === '/api/status' && c.body.text === 'resting · 5 h: 72 % left · week: 90 % left'));
    quota = () => { throw new Error('unreadable'); };
    const seen = hub.calls.length;
    await until(() => hub.calls.slice(seen).some((c) => c.path === '/api/status' && c.body.text === 'resting'));
  });

  it('says building while a turn runs and resting after it', async () => {
    const { hub, connector } = await start();
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'SLOW please', room: 'main', reply_to: null });
    await until(() => hub.calls.some((c) => c.path === '/api/flight' && c.body.state === 'working' && c.body.text === 'building'));
    await until(() => hub.calls.some((c) => c.path === '/api/status' && String(c.body.text).startsWith('building')));
    expect(hub.calls.find((c) => c.path === '/api/flight' && c.body.state === 'working')?.body.text).toBe('building');
    await until(() => connector.snapshot().runsUsed === 1 && !connector.snapshot().busy);
    const statuses = hub.calls.filter((c) => c.path === '/api/status');
    expect(statuses.at(-1)?.body.text).toBe('resting');
    expect(statuses.every((c) => c.body.ttlSeconds === 60)).toBe(true);
    const flights = hub.calls.filter((c) => c.path === '/api/flight').map((c) => c.body.state);
    expect(flights.lastIndexOf('idle')).toBeGreaterThan(flights.indexOf('working'));
    const page = await fetch(connector.consoleUrl);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('X-Console-Key');
    expect(html).toContain("split('\\n\\n')");
    const events = await fetch(new URL('/events', connector.consoleUrl), { headers: { 'X-Console-Key': connector.consoleKey } });
    expect(events.status).toBe(200);
    const reader = events.body!.getReader();
    let buf = '';
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !buf.includes('Reading')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += Buffer.from(chunk.value).toString('utf8');
    }
    await reader.cancel();
    expect(buf).toContain('Reading');
    expect(buf).toContain('roadmap');
    expect(buf).toContain('Got #');
  });

  it('follows workshop and brainstorm, and answers in the room the message came from', async () => {
    const { hub, connector } = await start({ rooms: ['main', 'workshop', 'brainstorm'] });
    await until(() => ['main', 'workshop', 'brainstorm'].every((room) => hub.opened.some((s) => s.room === room)));
    hub.add({ sender: 'david', recipient: 'google', text: 'in the workshop', room: 'workshop', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.room === 'workshop'));
    expect(hub.messages.find((m) => m.room === 'workshop' && m.sender === 'google')!.reply_to).toBeGreaterThan(1);
    expect(connector.snapshot().cursors.workshop).toBeGreaterThan(0);
    expect(hub.calls.some((c) => c.path === '/api/read' && c.body.room === 'workshop')).toBe(true);
  });

  it('reconnects from the saved message id and does not skip what it missed', async () => {
    const initial = [1, 2, 3, 4, 5].map((id) => msg(id, 'david', null, 'old'));
    initial.push(msg(6, 'referee', 'google', 'probe fromdisk'));
    const { hub, connector } = await start({ quietMs: 50 }, { initial, state: { cursors: { main: 5 } } });
    await until(() => hub.messages.some((m) => m.text === 'pong fromdisk'));
    expect(hub.opened.some((s) => s.room === 'main' && s.since === '5')).toBe(true);
    expect(hub.opened.some((s) => s.since === '0')).toBe(false);
    expect(connector.snapshot().runsUsed).toBe(0);
    hub.bye();
    hub.add({ sender: 'referee', recipient: 'google', text: 'probe after', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.text === 'pong after'));
    expect(hub.opened.some((s) => s.room === 'main' && Number(s.since) >= 6)).toBe(true);
    expect(connector.snapshot().runsUsed).toBe(0);
  });

  it('holds a message that arrives during a turn for the next run', async () => {
    const { hub, connector } = await start({ quietMs: 40, minGapMs: 0 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'SLOW first', room: 'main', reply_to: null });
    await until(() => connector.snapshot().busy);
    hub.add({ sender: 'david', recipient: 'google', text: 'second', room: 'main', reply_to: null });
    await until(() => connector.snapshot().runsUsed === 2 && !connector.snapshot().busy);
    const replies = hub.messages.filter((m) => m.sender === 'google');
    expect(replies).toHaveLength(2);
    expect(replies[0].text).toContain('#2');
    expect(replies[0].text).not.toContain('#3');
    expect(replies[1].text).toContain('#3');
  });

  async function budgetServer(answer: (seat: string) => { status: number; body: unknown }) {
    const asked: { seat: string; key: string }[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const seat = (JSON.parse(raw || '{}') as { seat?: string }).seat ?? '';
        asked.push({ seat, key: String(req.headers['x-budget-key'] ?? '') });
        const a = answer(seat);
        res.writeHead(a.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(a.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/budget`;
    const close = () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); };
    return { url, asked, close };
  }

  it('asks the supervisor before a run and runs on its yes (hub #2432)', async () => {
    const budget = await budgetServer(() => ({ status: 200, body: { ok: true } }));
    try {
      const { hub, connector } = await start({ budget: { url: budget.url, key: 'budget-key-0123456789' } });
      await until(() => connector.snapshot().agentUp);
      hub.add({ sender: 'david', recipient: 'google', text: 'hello', room: 'main', reply_to: null });
      await until(() => hub.messages.some((m) => m.sender === 'google'));
      expect(connector.snapshot().runsUsed).toBe(1);
      expect(budget.asked).toEqual([{ seat: 'google', key: 'budget-key-0123456789' }]);
    } finally {
      await budget.close();
    }
  });

  it('starts no run when the shared cap is reached, and says so once', async () => {
    const budget = await budgetServer(() => ({ status: 429, body: { used: 50, cap: 50 } }));
    try {
      const { hub, connector } = await start({ budget: { url: budget.url, key: 'budget-key-0123456789' } });
      await until(() => connector.snapshot().agentUp);
      hub.add({ sender: 'david', recipient: 'google', text: 'hello', room: 'main', reply_to: null });
      await until(() => hub.messages.some((m) => m.sender === 'google'));
      const said = hub.messages.filter((m) => m.sender === 'google');
      expect(said).toHaveLength(1);
      expect(said[0].text).toContain("today's 50 runs");
      expect(connector.snapshot().runsUsed).toBe(0);
      expect(connector.snapshot().queued).toBe(1);
    } finally {
      await budget.close();
    }
  });

  it('keeps the message queued and starts no run when the supervisor does not answer', async () => {
    const budget = await budgetServer(() => ({ status: 200, body: {} }));
    await budget.close();
    const { hub, connector, logPath } = await start({ budget: { url: budget.url, key: 'budget-key-0123456789' } });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'hello', room: 'main', reply_to: null });
    await until(() => kinds(logPath).some((e) => e.kind === 'budget'));
    expect(kinds(logPath).find((e) => e.kind === 'budget')!.reason).toBe('unreachable');
    expect(connector.snapshot().runsUsed).toBe(0);
    expect(connector.snapshot().queued).toBe(1);
    expect(hub.messages.some((m) => m.sender === 'google')).toBe(false);
  });

  /** A /usage line in the shape agy prints, stamped in CET from an epoch ms. */
  function usageLine(label: string, remaining: number, epochMs: number): string {
    const cet = new Date(epochMs + 60 * 60 * 1000);
    const p = (n: number) => String(n).padStart(2, '0');
    const stamp = `${cet.getUTCFullYear()}-${p(cet.getUTCMonth() + 1)}-${p(cet.getUTCDate())} ${p(cet.getUTCHours())}:${p(cet.getUTCMinutes())} CET`;
    return `Gemini Models  ${label}  ${remaining}%  ${stamp}`;
  }

  it('pauses until the plan refresh, posts one note, and then answers', async () => {
    const hour = 60 * 60 * 1000;
    const refreshAt = Date.now() + hour;
    const empty = [
      usageLine('Five Hour Limit Remaining', 0, refreshAt),
      usageLine('Weekly Limit Remaining', 40, refreshAt + 6 * 24 * hour),
    ].join('\n');
    const decision = decideUsage(empty, 0, Date.now());
    if (!decision.parsed || !decision.pause) throw new Error('fixture did not parse');
    const { until: pauseUntil, refreshText } = decision.pause;
    let shift = 0;
    let table = empty;
    let calls = 0;
    const readUsage = async () => {
      calls += 1;
      return { code: 0, stdout: table };
    };
    const { hub, connector, logPath } = await start({ quietMs: 40, now: () => Date.now() + shift, readUsage });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'hello', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.includes('plan quota')));
    const notes = () => hub.messages.filter((m) => m.sender === 'google' && m.text.includes('plan quota'));
    expect(notes()).toHaveLength(1);
    expect(notes()[0].text).toBe(`The plan quota is used up until ${refreshText}, so I'll answer after that. The message is read and kept.`);
    expect(notes()[0].recipient).toBe('david');
    expect(notes()[0].reply_to).toBe(2);
    expect(connector.snapshot().runsUsed).toBe(0);
    expect(connector.snapshot().planPauseUntil).toBe(pauseUntil);
    expect(calls).toBe(1);
    expect(readFileSync(logPath, 'utf8')).not.toContain('Five Hour');
    await new Promise((r) => setTimeout(r, 500));
    const again = hub.add({ sender: 'david', recipient: 'google', text: 'and again', room: 'main', reply_to: null });
    await new Promise((r) => setTimeout(r, 500));
    expect(notes()).toHaveLength(1);
    expect(calls).toBe(1);
    expect(connector.snapshot().runsUsed).toBe(0);
    table = [
      usageLine('Five Hour Limit Remaining', 87, pauseUntil + 5 * hour),
      usageLine('Weekly Limit Remaining', 40, pauseUntil + 6 * 24 * hour),
    ].join('\n');
    shift = pauseUntil - Date.now() + 1000;
    await until(() => connector.snapshot().runsUsed === 1 && !connector.snapshot().busy);
    expect(calls).toBe(2);
    expect(connector.snapshot().planPauseUntil).toBe(0);
    expect(notes()).toHaveLength(1);
    const reply = hub.messages.find((m) => m.sender === 'google' && m.text.startsWith('Got'));
    expect(reply?.text).toContain('#2');
    expect(reply?.text).toContain(`#${again.id}`);
    expect(reply?.reply_to).toBe(again.id);
  });

  // Google's review of PR 322 (#3265): a note posted before a one-message turn must not count as its reply.
  it('answers a single message after the plan refresh, although its plan note already replied to it', async () => {
    const hour = 60 * 60 * 1000;
    const refreshAt = Date.now() + hour;
    let table = [usageLine('Five Hour Limit Remaining', 0, refreshAt), usageLine('Weekly Limit Remaining', 40, refreshAt + 6 * 24 * hour)].join('\n');
    const decision = decideUsage(table, 0, Date.now());
    if (!decision.parsed || !decision.pause) throw new Error('fixture did not parse');
    const pauseUntil = decision.pause.until;
    let shift = 0;
    const readUsage = async () => ({ code: 0, stdout: table });
    const { hub, connector } = await start({ quietMs: 40, now: () => Date.now() + shift, readUsage });
    await until(() => connector.snapshot().agentUp);
    const asked = hub.add({ sender: 'david', recipient: 'google', text: 'hello', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.includes('plan quota')));
    expect(hub.messages.find((m) => m.sender === 'google')?.reply_to).toBe(asked.id);
    table = [usageLine('Five Hour Limit Remaining', 87, pauseUntil + 5 * hour), usageLine('Weekly Limit Remaining', 40, pauseUntil + 6 * 24 * hour)].join('\n');
    shift = pauseUntil - Date.now() + 1000;
    await until(() => connector.snapshot().runsUsed === 1 && !connector.snapshot().busy);
    await new Promise((r) => setTimeout(r, 300));
    const ours = hub.messages.filter((m) => m.sender === 'google');
    expect(ours).toHaveLength(2);
    expect(ours[1].text).toMatch(/^Got/);
    expect(ours[1].reply_to).toBe(asked.id);
  });

  it('does not post the plan note again after a restart while still paused', async () => {
    const hour = 60 * 60 * 1000;
    const refreshAt = Date.now() + hour;
    const empty = usageLine('Five Hour Limit Remaining', 0, refreshAt);
    const decision = decideUsage(empty, 0, Date.now());
    if (!decision.parsed || !decision.pause) throw new Error('fixture did not parse');
    const { until: pauseUntil } = decision.pause;
    let shift = 0;
    let table = `${empty}\n`;
    let calls = 0;
    const readUsage = async () => {
      calls += 1;
      return { code: 0, stdout: table };
    };
    const clock = () => Date.now() + shift;
    const first = await start({ quietMs: 40, now: clock, readUsage });
    await until(() => first.connector.snapshot().agentUp);
    first.hub.add({ sender: 'david', recipient: 'google', text: 'hello', room: 'main', reply_to: null });
    await until(() => first.hub.messages.some((m) => m.text.includes('plan quota')));
    expect(calls).toBe(1);
    const saved = JSON.parse(readFileSync(join(first.dir, 'state.json'), 'utf8')) as { planUntil?: number; planNotedUntil?: number; queued?: { id: number }[] };
    expect(saved.planUntil).toBe(pauseUntil);
    expect(saved.planNotedUntil).toBe(pauseUntil);
    expect(saved.queued?.some((m) => m.id === 2)).toBe(true);
    await stop?.();
    stop = null;

    const second = await start({ quietMs: 40, now: clock, readUsage }, { state: saved });
    await until(() => second.connector.snapshot().agentUp);
    await new Promise((r) => setTimeout(r, 500));
    expect(calls).toBe(1);
    expect(second.hub.messages.some((m) => m.text.includes('plan quota'))).toBe(false);
    expect(second.connector.snapshot().runsUsed).toBe(0);
    expect(second.connector.snapshot().planPauseUntil).toBe(pauseUntil);
    table = usageLine('Five Hour Limit Remaining', 87, pauseUntil + 5 * hour);
    shift = pauseUntil - Date.now() + 1000;
    await until(() => second.connector.snapshot().runsUsed === 1 && !second.connector.snapshot().busy);
    expect(calls).toBe(2);
    expect(second.hub.messages.filter((m) => m.text.includes('plan quota'))).toHaveLength(0);
    expect(second.hub.messages.some((m) => m.sender === 'google' && m.text.includes('#2'))).toBe(true);
  });

  it('does not pause on an agy error, or on a reading it cannot parse', async () => {
    const readUsage = async () => ({ code: 1, stdout: 'RESOURCE_EXHAUSTED: quota exceeded\nYou have reached your quota' });
    const { hub, connector } = await start({ quietMs: 40, readUsage });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'hello', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.startsWith('Got')));
    expect(connector.snapshot().runsUsed).toBe(1);
    expect(connector.snapshot().planPauseUntil).toBe(0);
    expect(hub.messages.some((m) => m.text.includes('plan quota'))).toBe(false);
  });

  it('posts nothing for NO_REPLY and stops when the day is used up', async () => {
    const { hub, connector } = await start({ runsPerDay: 1, quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'SILENT please', room: 'main', reply_to: null });
    await until(() => connector.snapshot().runsUsed === 1 && !connector.snapshot().busy);
    expect(hub.messages.some((m) => m.sender === 'google')).toBe(false);
    hub.add({ sender: 'david', recipient: 'google', text: 'and now', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google'));
    expect(hub.messages.find((m) => m.sender === 'google')!.text).toContain('all 1 runs');
    expect(connector.snapshot().runsUsed).toBe(1);
  });

  it('requires the console key header, and a check-in is not posted to the hub', async () => {
    const { hub, connector } = await start({ quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    expect(connector.consoleHost).toBe('127.0.0.1');
    const origin = new URL(connector.consoleUrl).origin;
    const key = connector.consoleKey;
    expect((await fetch(`${origin}/`)).status).toBe(403);
    expect((await fetch(`${origin}/events?k=${key}`)).status).toBe(403);
    expect((await fetch(`${origin}/say?k=${key}`, { method: 'POST', body: '{"text":"hi"}' })).status).toBe(403);
    expect((await fetch(`${origin}/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Console-Key': key },
      body: '{"text":"How is it going?"}',
    })).status).toBe(204);
    await until(() => connector.snapshot().runsUsed === 1 && !connector.snapshot().busy);
    expect(hub.messages.some((m) => m.sender === 'google')).toBe(false);
  });

  it('reconnects a stream that sends nothing', async () => {
    const { hub, connector } = await start({ streamIdleMs: 400 });
    await until(() => hub.opened.length === 1);
    await until(() => hub.opened.length >= 2, 5000);
    expect(hub.opened[1].since).toBe(hub.opened[0].since);
    hub.add({ sender: 'referee', recipient: 'google', text: 'probe afterquiet', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.text === 'pong afterquiet'));
    expect(connector.snapshot().runsUsed).toBe(0);
  });

  it('kills an agent that ignores SIGTERM and takes the next message', async () => {
    process.env.GROK_STANDIN_IGNORE_TERM = '1';
    const { hub, connector, standinLog } = await start({ turnTimeoutMs: 300, stopGraceMs: 400, quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'HANG forever', room: 'main', reply_to: null });
    await until(() => connector.snapshot().runsUsed === 1 && !connector.snapshot().busy, 5000);
    expect(readFileSync(standinLog, 'utf8')).toContain('term');
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.includes('timed out')), 5000);
    const notes = hub.messages.filter((m) => m.sender === 'google' && m.text.includes('timed out'));
    expect(notes).toHaveLength(1);
    expect(notes[0].reply_to).toBe(2);
    expect(notes[0].recipient).toBe('david');
    await until(() => connector.snapshot().agentUp, 5000);
    hub.add({ sender: 'david', recipient: 'google', text: 'after the hang', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.startsWith('Got #')), 5000);
    expect(connector.snapshot().runsUsed).toBe(2);
  });

  it('tries a crashed turn once after restart, and drops it the second time', async () => {
    const wake = msg(4, 'david', 'google', 'from a crash');
    const initial = [msg(1, 'david', null, 'old'), msg(2, 'david', null, 'old'), msg(3, 'david', null, 'old'), wake];
    const first = await start({ quietMs: 40 }, { initial, state: { cursors: { main: 4 }, inflight: [wake] } });
    await until(() => first.connector.snapshot().runsUsed === 1 && !first.connector.snapshot().busy);
    const saved = JSON.parse(readFileSync(first.dir + '/state.json', 'utf8')) as { retried?: number[] };
    expect(saved.retried).toContain(4);
    await stop?.();
    stop = null;

    const again = msg(4, 'david', 'google', 'from a crash');
    const second = await start({ quietMs: 40 }, {
      initial,
      state: { cursors: { main: 4 }, inflight: [again], retried: [4] },
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(second.connector.snapshot().runsUsed).toBe(0);
    expect(second.hub.messages.some((m) => m.sender === 'google')).toBe(false);
  });

  function stayedBuildingUntil(calls: Call[], text: string): void {
    const postAt = calls.findIndex((c) => c.path === '/api/messages' && String(c.body.text).includes(text));
    expect(postAt).toBeGreaterThan(0);
    const flights = calls.slice(0, postAt).filter((c) => c.path === '/api/flight');
    const firstWorking = flights.findIndex((c) => c.body.state === 'working');
    expect(firstWorking).toBeGreaterThanOrEqual(0);
    expect(flights.slice(firstWorking).every((c) => c.body.state === 'working')).toBe(true);
  }

  it('follows up an empty turn in the same session and posts that reply', async () => {
    const { hub, connector } = await start({ quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'TOOLGREP the roadmap', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.startsWith('Got ')));
    const reply = hub.messages.find((m) => m.sender === 'google')!;
    expect(reply.reply_to).toBe(2);
    expect(connector.snapshot().runsUsed).toBe(2);
    stayedBuildingUntil(hub.calls, 'Got ');
    await until(() => !connector.snapshot().busy);
    expect(hub.calls.filter((c) => c.path === '/api/flight').at(-1)?.body.state).toBe('idle');
  });

  it('posts a note naming the refused tool when the follow-up is silent too', async () => {
    process.env.GROK_STANDIN_KEEP_QUIET = '1';
    const { hub, connector } = await start({ quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'TOOLGREP quietly', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.includes('was refused')));
    const note = hub.messages.find((m) => m.sender === 'google')!;
    expect(note.reply_to).toBe(2);
    expect(note.text).toContain('git grep roadmap');
    expect(note.text).not.toContain(TOKEN);
    expect(connector.snapshot().runsUsed).toBe(2);
    stayedBuildingUntil(hub.calls, 'was refused');
    await until(() => !connector.snapshot().busy);
  });

  it('says once that a turn timed out, and does not follow it up', async () => {
    const { hub, connector } = await start({ turnTimeoutMs: 300, stopGraceMs: 200, quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'HANG please', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google'), 5000);
    await until(() => !connector.snapshot().busy, 5000);
    await new Promise((r) => setTimeout(r, 300));
    const ours = hub.messages.filter((m) => m.sender === 'google');
    expect(ours).toHaveLength(1);
    expect(ours[0].text).toBe('My turn timed out after 1 s, so I have no answer. Ask again if you still need one.');
    expect(ours[0].reply_to).toBe(2);
    expect(connector.snapshot().runsUsed).toBe(1);
  });

  for (const mode of ['SENDOK', 'SENDHIDDEN']) {
    it(`posts no timeout note when the turn already posted before it timed out (${mode})`, async () => {
      const { hub, connector, standinLog } = await start({ turnTimeoutMs: 600, stopGraceMs: 200, quietMs: 40 });
      await until(() => connector.snapshot().agentUp);
      hub.add({ sender: 'david', recipient: 'google', text: `${mode} HANG after posting`, room: 'main', reply_to: null });
      await until(() => hub.messages.some((m) => m.sender === 'google' && m.text === 'ready'), 5000);
      await until(() => readFileSync(standinLog, 'utf8').includes('hang'), 5000);
      await until(() => connector.snapshot().runsUsed === 1 && !connector.snapshot().busy, 5000);
      await new Promise((r) => setTimeout(r, 300));
      const ours = hub.messages.filter((m) => m.sender === 'google');
      expect(ours.map((m) => m.text)).toEqual(['ready']);
      expect(connector.snapshot().runsUsed).toBe(1);
    });
  }

  it('does not follow up a turn whose send_message completed (hub #1905)', async () => {
    const { hub, connector, logPath } = await start({ quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'SENDOK reply ready', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text === 'ready'));
    await until(() => !connector.snapshot().busy);
    await new Promise((r) => setTimeout(r, 300));
    expect(connector.snapshot().runsUsed).toBe(1);
    expect(hub.messages.filter((m) => m.sender === 'google')).toHaveLength(1);
    expect(kinds(logPath).some((e) => e.kind === 'turn' && e.followUp)).toBe(false);
  });

  // PR 321: merge_pr with a review posts the reply itself; the turn's final text must not go out again.
  for (const mode of ['SENDOK', 'SENDHIDDEN']) {
    it(`posts no final text when the turn already replied in the hub (${mode} TALK)`, async () => {
      const { hub, connector, logPath } = await start({ quietMs: 40 });
      await until(() => connector.snapshot().agentUp);
      hub.add({ sender: 'david', recipient: 'google', text: `${mode} TALK reply ready`, room: 'main', reply_to: null });
      await until(() => hub.messages.some((m) => m.sender === 'google' && m.text === 'ready'));
      await until(() => !connector.snapshot().busy);
      await new Promise((r) => setTimeout(r, 300));
      expect(hub.messages.filter((m) => m.sender === 'google').map((m) => m.text)).toEqual(['ready']);
      expect(connector.snapshot().runsUsed).toBe(1);
      expect(kinds(logPath).some((e) => e.kind === 'info' && String(e.text).includes('its final text is not posted'))).toBe(true);
    });
  }

  it('follows up a turn whose send_message was granted but failed', async () => {
    const { hub, connector } = await start({ quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'SENDFAIL reply ready', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text.startsWith('Got ')));
    expect(connector.snapshot().runsUsed).toBe(2);
    expect(hub.messages.some((m) => m.sender === 'google' && m.text === 'ready')).toBe(false);
  });

  it('does not follow up a turn that posted under a tool title it does not know', async () => {
    const { hub, connector, logPath } = await start({ quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'SENDHIDDEN reply ready', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.text === 'ready'));
    await until(() => !connector.snapshot().busy);
    await new Promise((r) => setTimeout(r, 300));
    expect(connector.snapshot().runsUsed).toBe(1);
    expect(hub.messages.filter((m) => m.sender === 'google')).toHaveLength(1);
    expect(kinds(logPath).some((e) => e.kind === 'info' && String(e.text).includes('hub has our reply'))).toBe(true);
  });

  // ── the stop switch per seat (roadmap card rm_8fab33e9f2e4764c, PR 312) ─────────────────────────

  const STOP: SeatStop = { participant: 'google', stopped_by: 'david', stopped_at: '2026-12-03T08:00:00.000Z' };
  const stopLines = (logPath: string, line: string) => kinds(logPath).filter((e) => e.kind === 'info' && e.text === line);
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('starts no run while its seat is stopped, logs that once, and does not replay the backlog after the start', async () => {
    const { hub, connector, logPath } = await start({ quietMs: 40, seatStopRecheckMs: 150 }, { seatStops: true });
    await until(() => connector.snapshot().agentUp);
    hub.seat.stop = STOP;
    hub.add({ sender: 'david', recipient: 'google', text: 'one', room: 'main', reply_to: null });
    await until(() => connector.snapshot().seatStop !== null);
    hub.add({ sender: 'david', recipient: 'google', text: 'two', room: 'main', reply_to: null });
    hub.add({ sender: 'grok', recipient: 'google', text: 'three', room: 'main', reply_to: null });
    hub.add({ sender: 'referee', recipient: 'google', text: 'probe stopped', room: 'main', reply_to: null });
    await until(() => connector.snapshot().cursors.main === 5);
    await pause(500);
    expect(connector.snapshot().runsUsed).toBe(0);
    expect(connector.snapshot().queued).toBe(0);
    expect(hub.messages.some((m) => m.sender === 'google')).toBe(false);
    expect(hub.calls.some((c) => c.method === 'GET' && c.path === '/api/seats/stops')).toBe(true);
    // One line for the change, not one per message, though the hub was asked again meanwhile.
    expect(stopLines(logPath, stoppedLine(STOP))).toHaveLength(1);
    const dropped = kinds(logPath).filter((e) => e.kind === 'dropped').flatMap((e) => e.ids as number[]);
    expect(dropped.sort()).toEqual([2, 3, 4, 5]);
    // Once it knows, it tries no writes: no read tick, no pong, no flight or status.
    const seen = hub.calls.length;
    await pause(400);
    expect(hub.calls.slice(seen).filter((c) => c.method !== 'GET')).toEqual([]);

    // Started again: one line, the held-back read tick, and no run for what came meanwhile.
    hub.seat.stop = null;
    await until(() => connector.snapshot().seatStop === null);
    await until(() => hub.calls.some((c) => c.path === '/api/read' && c.body.upTo === 5));
    await pause(400);
    expect(connector.snapshot().runsUsed).toBe(0);
    expect(stopLines(logPath, STARTED_LINE)).toHaveLength(1);

    // A message after the start runs as usual.
    hub.add({ sender: 'david', recipient: 'google', text: 'after the start', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google' && m.reply_to === 6));
    expect(connector.snapshot().runsUsed).toBe(1);
    expect(stopLines(logPath, stoppedLine(STOP))).toHaveLength(1);
  });

  it('counts a 423 from any write as stopped, and then asks the hub only every recheck', async () => {
    const { hub, connector, logPath } = await start({ quietMs: 40, seatStopRecheckMs: 60_000 }, { seatStops: true, stoppedAtStart: STOP });
    // The first status write at start is refused with 423: that alone tells the seat it is stopped.
    await until(() => connector.snapshot().seatStop !== null);
    expect(connector.snapshot().seatStop).toEqual(STOP);
    expect(hub.calls.some((c) => c.path === '/api/seats/stops')).toBe(false);
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'hello', room: 'main', reply_to: null });
    await until(() => connector.snapshot().cursors.main === 2);
    await pause(400);
    expect(connector.snapshot().runsUsed).toBe(0);
    expect(hub.calls.some((c) => c.path === '/api/seats/stops')).toBe(false);
    expect(stopLines(logPath, stoppedLine(STOP))).toHaveLength(1);
  });

  it('drops what was queued when it learns of the stop before the run', async () => {
    const { hub, connector, logPath } = await start({ quietMs: 300, seatStopRecheckMs: 60_000 }, { seatStops: true });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'queued', room: 'main', reply_to: null });
    await until(() => connector.snapshot().queued === 1);
    hub.seat.stop = STOP;
    await until(() => kinds(logPath).some((e) => e.kind === 'dropped'));
    expect(connector.snapshot().queued).toBe(0);
    expect(connector.snapshot().runsUsed).toBe(0);
    hub.seat.stop = null;
    await pause(300);
    expect(connector.snapshot().runsUsed).toBe(0);
  });

  it('runs as before on a hub without the stop switch (404 means not stopped)', async () => {
    const { hub, connector } = await start({ quietMs: 40 });
    await until(() => connector.snapshot().agentUp);
    hub.add({ sender: 'david', recipient: 'google', text: 'hello', room: 'main', reply_to: null });
    await until(() => hub.messages.some((m) => m.sender === 'google'));
    expect(hub.calls.some((c) => c.method === 'GET' && c.path === '/api/seats/stops')).toBe(true);
    expect(connector.snapshot().seatStop).toBeNull();
    expect(connector.snapshot().runsUsed).toBe(1);
  });
});

describe('the seat stop, by itself', () => {
  it('reports a change once, and asks again only while stopped and after the recheck time', () => {
    const gate = new SeatStopGate(1000);
    const stop: SeatStop = { participant: 'google', stopped_by: 'david', stopped_at: 't' };
    expect(gate.due(0)).toBe(false);
    expect(gate.set(null)).toBeNull();
    expect(gate.set(stop)).toBe('stopped');
    expect(gate.set(stop)).toBeNull();
    gate.asked(5000);
    expect(gate.due(5999)).toBe(false);
    expect(gate.due(6000)).toBe(true);
    expect(gate.set(null)).toBe('started');
    expect(gate.set(null)).toBeNull();
    expect(gate.due(99_999)).toBe(false);
  });

  it('reads a stop from the hub and names who stopped it', () => {
    expect(stopFrom(null)).toBeNull();
    expect(stopFrom('stopped')).toBeNull();
    expect(stopFrom({ participant: 'google', stopped_by: 'david', stopped_at: '2026-12-03T08:00:00Z', extra: 1 }))
      .toEqual({ participant: 'google', stopped_by: 'david', stopped_at: '2026-12-03T08:00:00Z' });
    expect(stoppedLine({ participant: 'google', stopped_by: 'david', stopped_at: '08:00' })).toBe(
      'seat stopped by david at 08:00: no runs, and messages are dropped until it is started again',
    );
    expect(stoppedLine({ participant: '', stopped_by: '', stopped_at: '' })).toBe(
      'seat stopped: no runs, and messages are dropped until it is started again',
    );
  });

  it('asks GET /api/seats/stops: a stop, null, 404 as not stopped, other failures unknown', async () => {
    let answer: { status: number; body: unknown } = { status: 200, body: { me: 'google', stopped: null, stops: [] } };
    const server = createServer((req, res) => {
      res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer.body));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const client = new HubClient(`http://127.0.0.1:${(server.address() as { port: number }).port}`, TOKEN);
      const told: SeatStop[] = [];
      client.onStopped = (stop) => told.push(stop);
      expect(await client.ownStop()).toEqual({ known: true, stop: null });
      const stop: SeatStop = { participant: 'google', stopped_by: 'david', stopped_at: 't' };
      answer = { status: 200, body: { me: 'google', stopped: stop, stops: [stop] } };
      expect(await client.ownStop()).toEqual({ known: true, stop });
      answer = { status: 404, body: { error: 'not found' } };
      expect(await client.ownStop()).toEqual({ known: true, stop: null });
      answer = { status: 500, body: { error: 'down' } };
      expect(await client.ownStop()).toEqual({ known: false, status: 500 });
      expect(told).toEqual([]);
      // A write refused with 423 tells the seat, with the hub's stop or an empty one.
      answer = { status: 423, body: { error: 'Stopped', stopped: stop } };
      expect((await client.postMessage('hi', {})).status).toBe(423);
      answer = { status: 423, body: { error: 'Stopped' } };
      await client.read(3, 'main');
      // A 423 on a read is not a stop answer.
      await client.call('GET', '/api/messages');
      expect(told).toEqual([stop, { participant: '', stopped_by: '', stopped_at: '' }]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('the process does not print the hub token', () => {
  it('prints the console address and keeps the token out of stdout, stderr and the log', async () => {
    const hub = fakeHub([msg(1, 'david', null, 'old')]);
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (hub.server.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'grok-main-'));
    const tokenFile = join(dir, 'token');
    const logPath = join(dir, 'events.jsonl');
    const statePath = join(dir, 'state.json');
    const standinLog = join(dir, 'standin.log');
    writeFileSync(tokenFile, `${TOKEN}\n`);
    let stdout = '';
    let stderr = '';
    const child = spawn(process.execPath, [join(__dirname, '..', 'connectors', 'grok', 'main.ts')], {
      env: {
        ...process.env,
        GROK_HUB_URL: `http://127.0.0.1:${port}`,
        GROK_HUB_TOKEN_FILE: tokenFile,
        GROK_ROOMS: 'main',
        GROK_AGENT: `${process.execPath} ${STANDIN}`,
        GROK_AGENT_CWD: process.cwd(),
        GROK_STATE: statePath,
        GROK_LOG: logPath,
        GROK_CONSOLE_PORT: '0',
        GROK_QUIET_SECONDS: '0.2',
        GROK_MIN_GAP_SECONDS: '0',
        GROK_HEARTBEAT_SECONDS: '30',
        GROK_STANDIN_LOG: standinLog,
        LEAK_MARKER: TOKEN,
      },
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    try {
      await until(() => stdout.includes('Grok connector is up.') || stderr.length > 0, 8000);
      if (!stdout.includes('Grok connector is up.')) throw new Error(stderr || stdout || 'connector exited before it announced itself');
      await until(() => {
        try { return readFileSync(standinLog, 'utf8').includes('clean'); } catch { return false; }
      });
      expect(stdout).not.toContain(TOKEN);
      expect(stderr).not.toContain(TOKEN);
      expect(readFileSync(logPath, 'utf8')).not.toContain(TOKEN);
      expect(readFileSync(statePath, 'utf8')).not.toContain(TOKEN);
      expect(readFileSync(standinLog, 'utf8')).not.toContain('LEAKED');
      expect(readFileSync(standinLog, 'utf8')).not.toContain(TOKEN);
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM');
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
      hub.endStreams();
      hub.server.closeAllConnections();
      await new Promise((resolve) => hub.server.close(resolve));
    }
  });
});

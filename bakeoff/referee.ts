// The bake-off referee (playground #1701, #1705, #1708): runs one slot against whichever connector
// is on duty, and records what it sees in the hub's own timestamps. It shares no code with any
// connector. See bakeoff/README.md.
//
//   node bakeoff/referee.ts slot --slot A1 --connector claude [--minutes 40] [--agent google] [--drill]
//   node bakeoff/referee.ts score [results.jsonl]
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { SAMPLE_MS, clockWatch, expectedAt, planSlot, rank, score, type Observation, type Score } from './score.ts';

interface Msg { id: number; sender: string; recipient: string | null; text: string; created_at: string; reply_to: number | null }
interface Read { participant: string; up_to: number; updated_at: string }

/** The answer ping (costs the agent one run) and the task (one run): the same in every slot. */
export const ANSWER_TEXT = 'Bake-off check: please reply with the single word «ready».';
export const TASK_TEXT = [
  'Bake-off task (the same in every slot). Please answer all three in one reply:',
  '1. In one sentence: what does the hub\'s «read» tick tell the others?',
  '2. Look at the roadmap: name the card at the top of «Now» and its owner.',
  '3. Rewrite this sentence in plain words, at most 12 words: «The connector facilitates the low-latency propagation of messages to the agent.»',
].join('\n');

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  if (fallback !== undefined) return fallback;
  console.error(`Missing --${name}.`);
  process.exit(2);
};
const flag = (name: string) => process.argv.includes(`--${name}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nonce = () => Math.random().toString(36).slice(2, 8);

class Hub {
  readonly url: string;
  private token: string;
  constructor(url: string, token: string) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
  }
  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${this.url}${path}`, { method, headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  }
  async post(text: string, to: string): Promise<Msg> {
    const res = await this.call('POST', '/api/messages', { text, to });
    if (res.status !== 201) throw new Error(`post: ${res.status} ${JSON.stringify(res.data)}`);
    return res.data.message as Msg;
  }
  /** Follows the main room's stream; reconnects for ever until `signal` aborts. */
  async follow(since: () => number, on: (event: string, data: unknown) => void, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const res = await fetch(`${this.url}/api/stream?since=${since()}`, { headers: { Authorization: `Bearer ${this.token}` }, signal });
        if (!res.body) throw new Error(`stream: ${res.status}`);
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop() ?? '';
          for (const part of parts) {
            const event = /^event: (.*)$/m.exec(part)?.[1];
            const data = part.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
            if (event && data) on(event, JSON.parse(data));
          }
        }
      } catch {
        if (!signal.aborted) await sleep(1000);
      }
    }
  }
}

function token(): string {
  const file = process.env.REFEREE_TOKEN_FILE;
  if (file) return readFileSync(file, 'utf8').trim();
  const t = process.env.REFEREE_TOKEN;
  if (!t) {
    console.error('Set REFEREE_TOKEN_FILE (a file with only the referee\'s hub token) or REFEREE_TOKEN.');
    process.exit(2);
  }
  return t;
}

async function runSlot() {
  const hubUrl = process.env.REFEREE_HUB_URL;
  if (!hubUrl) {
    console.error('Set REFEREE_HUB_URL.');
    process.exit(2);
  }
  const slot = arg('slot');
  const connector = arg('connector');
  const agent = arg('agent', 'google');
  const minutes = Number(arg('minutes', '40'));
  const out = arg('out', 'bakeoff/results.jsonl');
  const drill = flag('drill');
  const hub = new Hub(hubUrl, token());
  const record = (o: Observation) => {
    appendFileSync(out, `${JSON.stringify(o)}\n`);
    console.log(JSON.stringify(o));
  };

  // What the stream tells us: the agent's replies and its read position, in the hub's time.
  const replies = new Map<number, Msg>();
  const reads: Read[] = [];
  let newest = Number(((await hub.call('GET', '/api/messages?limit=1')).data.messages as Msg[] | undefined)?.at(-1)?.id ?? 0);
  const stop = new AbortController();
  void hub.follow(() => newest, (event, data) => {
    if (event === 'messages') for (const m of data as Msg[]) {
      newest = Math.max(newest, m.id);
      if (m.sender === agent && m.reply_to && !replies.has(m.reply_to)) replies.set(m.reply_to, m);
    }
    if (event === 'reads') for (const r of data as Read[]) if (r.participant === agent) reads.push(r);
  }, stop.signal);
  const readAt = (id: number) => reads.filter((r) => r.up_to >= id).map((r) => r.updated_at).sort()[0] ?? null;
  const waitFor = async (check: () => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await sleep(200);
  };

  const plan = planSlot(minutes * 60, { drill });
  const start = Date.now();
  const at = (s: number) => sleep(Math.max(0, start + s * 1000 - Date.now()));
  const windows: { from: number; to: number | null }[] = [];
  console.error(`Slot ${slot} (${connector}) for ${minutes} min: ${plan.probes.length} probes, answer ping at ${plan.answerAt} s, task at ${plan.taskAt} s${plan.drillAt ? `, drill at ${plan.drillAt} s` : ''}.`);

  // Every 10 s: is the agent alive, and does its chip say what we know is true? First: did this
  // computer miss time (asleep, or a stalled event loop)? The score leaves such a clock gap out.
  const watch = clockWatch(SAMPLE_MS);
  const sampler = setInterval(async () => {
    const gap = watch.tick();
    if (gap) {
      record({ kind: 'clock-gap', slot, connector, start: new Date(gap.start).toISOString(), end: new Date(gap.end).toISOString(), seconds: gap.seconds, monoSeconds: gap.monoSeconds, cause: gap.cause });
      console.error(`Clock gap: ${gap.seconds} s (${gap.cause === 'sleep' ? 'the computer slept' : 'the event loop stalled'}). Run long slots under scripts/keep-awake.sh.`);
    }
    const res = await hub.call('GET', '/api/health').catch(() => null);
    const me = ((res?.data.agents as { participant: string; heard_ago_ms: number | null; word: string }[] | undefined) ?? []).find((a) => a.participant === agent);
    const now = new Date().toISOString();
    record({ kind: 'beat', slot, connector, at: now, heardAgoMs: me?.heard_ago_ms ?? null, word: me?.word ?? 'missing' });
    const expect = expectedAt(Date.now(), windows);
    if (expect) record({ kind: 'status', slot, connector, at: now, expect, word: me?.word ?? 'missing' });
  }, SAMPLE_MS);

  const probe = async () => {
    const m = await hub.post(`probe ${slot}-${nonce()}`, agent);
    await waitFor(() => replies.has(m.id) && readAt(m.id) !== null, 60_000);
    record({ kind: 'probe', slot, connector, id: m.id, sent: m.created_at, read: readAt(m.id), pong: replies.get(m.id)?.created_at ?? null });
  };

  const jobs: Promise<void>[] = plan.probes.map((s) => at(s).then(probe));
  jobs.push(at(plan.answerAt).then(async () => {
    const m = await hub.post(ANSWER_TEXT, agent);
    const w = { from: Date.now(), to: null as number | null };
    windows.push(w);
    await waitFor(() => replies.has(m.id), 600_000);
    w.to = Date.now();
    record({ kind: 'answer', slot, connector, id: m.id, sent: m.created_at, reply: replies.get(m.id)?.created_at ?? null });
  }));
  jobs.push(at(plan.taskAt).then(async () => {
    const m = await hub.post(TASK_TEXT, agent);
    const w = { from: Date.now(), to: null as number | null };
    windows.push(w);
    await waitFor(() => replies.has(m.id), 1_200_000);
    w.to = Date.now();
    const r = replies.get(m.id);
    record({ kind: 'task', slot, connector, id: m.id, sent: m.created_at, reply: r?.created_at ?? null, replyText: r?.text ?? null });
  }));
  if (plan.drillAt !== null) jobs.push(at(plan.drillAt).then(async () => {
    if (!process.stdin.isTTY) return console.error('Drill skipped: no terminal to confirm the kill.');
    console.error(`\nDRILL: kill -9 ${connector}'s connector now (all its processes), then press Enter.`);
    await new Promise<void>((r) => createInterface({ input: process.stdin }).once('line', () => r()));
    const killed = new Date().toISOString();
    let back: string | null = null;
    for (let i = 0; i < 60 && !back; i++) { // probes every 5 s for up to 5 minutes
      const m = await hub.post(`probe ${slot}-drill-${nonce()}`, agent);
      await waitFor(() => replies.has(m.id), 5000);
      back = replies.get(m.id)?.created_at ?? null;
    }
    record({ kind: 'drill', slot, connector, killed, back });
  }));

  await Promise.all(jobs);
  await at(minutes * 60);
  clearInterval(sampler);
  stop.abort();
  record({ kind: 'slot', slot, connector, start: new Date(start).toISOString(), end: new Date().toISOString() });
  console.error(`Slot ${slot} done. Results in ${out}.`);
}

/** «A1 40 min, paused 0 s; A2 …»: each slot's time without its clock gaps, and the gaps. */
function slotTimes(x: Score): string {
  return x.slotTimes.map((t) => `${t.slot} ${t.elapsedS === null ? '–' : `${Math.round(t.elapsedS / 6) / 10} min`}, paused ${t.pausedS} s`).join('; ');
}

function table(scores: Score[]): string {
  const ranks = rank(scores);
  const s = (v: number | null, unit = '') => (v === null ? '–' : `${v}${unit}`);
  const lines = [
    '| | delivery p50 / p95 | pong p95 | lost | answer | uptime | recovery | status right | task | gates | ranks L/R/S/T | sum | slot time |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of ranks) {
    const x = scores.find((c) => c.connector === r.connector)!;
    const gates = `${x.gates.deliveryP95Under2s ? '✓' : '✗'} p95<2s ${x.gates.uptime99 ? '✓' : '✗'} 99%`;
    lines.push(`| **${x.connector}** (${x.slots} slots) | ${s(x.deliveryP50, ' s')} / ${s(x.deliveryP95, ' s')} | ${s(x.pongP95, ' s')} | ${x.probesLost} | ${s(x.answerS, ' s')} | ${s(x.uptime, ' %')} | ${s(x.recoveryS, ' s')} | ${s(x.statusRight, ' %')} | ${s(x.taskS, ' s')} | ${gates} | ${r.latency}/${r.robust}/${r.status}/${r.throughput} | **${r.sum}** | ${slotTimes(x)} |`);
  }
  return lines.join('\n');
}

if (process.argv[2] === 'slot') await runSlot();
else if (process.argv[2] === 'score') {
  const file = process.argv[3] ?? 'bakeoff/results.jsonl';
  const obs = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Observation);
  console.log(table(score(obs)));
} else if (import.meta.filename === process.argv[1]) {
  console.error('Usage: node bakeoff/referee.ts slot --slot A1 --connector claude [--minutes 40] [--agent google] [--drill] [--out file]\n       node bakeoff/referee.ts score [file]');
  process.exit(64);
}

export { table };

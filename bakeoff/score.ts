// The referee's arithmetic, without input or output: the plan of a slot, and the scores from the
// raw observations. Everything is measured in the hub's own timestamps, never in a connector's.

export interface Plan {
  probes: number[]; // seconds into the slot
  answerAt: number;
  taskAt: number;
  drillAt: number | null;
}

/**
 * The slot's plan: `count` probes at random times, at least `gap` seconds apart, kept clear of the
 * answer ping, the task and the drill, so each measures one thing. `random` is injectable for tests.
 */
export function planSlot(slotSeconds: number, opts: { count?: number; gap?: number; drill?: boolean; random?: () => number } = {}): Plan {
  const count = opts.count ?? 8;
  const gap = opts.gap ?? 90;
  const random = opts.random ?? Math.random;
  const answerAt = Math.round(slotSeconds * 0.12);
  const taskAt = Math.round(slotSeconds * 0.35);
  const drillAt = opts.drill ? Math.round(slotSeconds * 0.75) : null;
  // Probes stay out of the busy windows: a turn after the answer ping and the task, and the drill.
  const busy: [number, number][] = [[answerAt - 30, answerAt + 180], [taskAt - 30, taskAt + 600]];
  if (drillAt !== null) busy.push([drillAt - 30, drillAt + 240]);
  const free = (t: number) => busy.every(([a, b]) => t < a || t > b);
  const probes: number[] = [];
  for (let tries = 0; probes.length < count && tries < 10_000; tries++) {
    const t = Math.round(30 + random() * (slotSeconds - 120));
    if (free(t) && probes.every((p) => Math.abs(p - t) >= gap)) probes.push(t);
  }
  return { probes: probes.sort((a, b) => a - b), answerAt, taskAt, drillAt };
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** One line of the raw record (JSON lines). Times are ISO strings from the hub unless named `local`. */
export type Observation =
  | { kind: 'probe'; slot: string; connector: string; id: number; sent: string; read: string | null; pong: string | null }
  | { kind: 'answer'; slot: string; connector: string; id: number; sent: string; reply: string | null }
  | { kind: 'task'; slot: string; connector: string; id: number; sent: string; reply: string | null; replyText: string | null }
  | { kind: 'beat'; slot: string; connector: string; at: string; heardAgoMs: number | null; word: string }
  | { kind: 'status'; slot: string; connector: string; at: string; expect: 'busy' | 'resting'; word: string }
  | { kind: 'drill'; slot: string; connector: string; killed: string; back: string | null };

const ms = (a: string, b: string | null) => (b ? Date.parse(b) - Date.parse(a) : null);
const BUSY = new Set(['building', 'reviewing']);
/** The longest the referee waits for an answer and a task; a missing reply counts as this (Grok, PR 187). */
export const ANSWER_CEILING_MS = 600_000;
export const TASK_CEILING_MS = 1_200_000;
/** Alive: the hub heard from the agent within the last minute. */
export const ALIVE_MS = 60_000;

export interface Score {
  connector: string;
  slots: number;
  deliveryP50: number | null;
  deliveryP95: number | null;
  pongP95: number | null;
  probesLost: number;
  answerS: number | null;
  uptime: number | null;
  recoveryS: number | null;
  statusRight: number | null;
  taskS: number | null;
  gates: { deliveryP95Under2s: boolean; uptime99: boolean };
}

/** The scores per connector from all observations. A lost probe counts as 60 s in the percentiles. */
export function score(obs: Observation[]): Score[] {
  const by = new Map<string, Observation[]>();
  for (const o of obs) by.set(o.connector, [...(by.get(o.connector) ?? []), o]);
  const out: Score[] = [];
  for (const [connector, list] of by) {
    const probes = list.filter((o): o is Extract<Observation, { kind: 'probe' }> => o.kind === 'probe');
    const delivery = probes.map((p) => ms(p.sent, p.read) ?? 60_000);
    const pongs = probes.map((p) => ms(p.sent, p.pong) ?? 60_000);
    const answers = list.filter((o): o is Extract<Observation, { kind: 'answer' }> => o.kind === 'answer').map((a) => ms(a.sent, a.reply) ?? ANSWER_CEILING_MS);
    const tasks = list.filter((o): o is Extract<Observation, { kind: 'task' }> => o.kind === 'task').map((t) => ms(t.sent, t.reply) ?? TASK_CEILING_MS);
    // The drill's planned downtime is measured as recovery, not counted against uptime (Grok, PR 187).
    const drillsRaw = list.filter((o): o is Extract<Observation, { kind: 'drill' }> => o.kind === 'drill');
    const inDrill = (b: { slot: string; at: string }) => drillsRaw.some((d) => d.slot === b.slot && b.at >= d.killed && b.at <= (d.back ?? '9999'));
    const beats = list.filter((o): o is Extract<Observation, { kind: 'beat' }> => o.kind === 'beat' && !inDrill(o));
    const statuses = list.filter((o): o is Extract<Observation, { kind: 'status' }> => o.kind === 'status');
    const drills = list.filter((o): o is Extract<Observation, { kind: 'drill' }> => o.kind === 'drill').map((d) => ms(d.killed, d.back) ?? 600_000);
    const uptime = beats.length ? beats.filter((b) => b.heardAgoMs !== null && b.heardAgoMs < ALIVE_MS).length / beats.length : null;
    const right = statuses.filter((s) => (s.expect === 'busy' ? BUSY.has(s.word) : s.word === 'resting')).length;
    const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
    const sec = (v: number | null) => (v === null ? null : Math.round(v / 100) / 10);
    const p95 = percentile(delivery, 95);
    out.push({
      connector,
      slots: new Set(list.map((o) => o.slot)).size,
      deliveryP50: sec(percentile(delivery, 50)),
      deliveryP95: sec(p95),
      pongP95: sec(percentile(pongs, 95)),
      probesLost: probes.filter((p) => !p.pong).length,
      answerS: sec(mean(answers)),
      uptime: uptime === null ? null : Math.round(uptime * 1000) / 10,
      recoveryS: sec(mean(drills)),
      statusRight: statuses.length ? Math.round((right / statuses.length) * 1000) / 10 : null,
      taskS: sec(mean(tasks)),
      gates: { deliveryP95Under2s: p95 !== null && p95 < 2000, uptime99: uptime !== null && uptime >= 0.99 },
    });
  }
  return out;
}

/**
 * Ranks 1…n on the four metrics (latency, robust, status, throughput) and their sum; lowest wins.
 * Equal values share a rank. A missing value ranks last.
 */
export function rank(scores: Score[]): { connector: string; latency: number; robust: number; status: number; throughput: number; sum: number }[] {
  const rankBy = (value: (s: Score) => number | null, lowerIsBetter: boolean) => {
    const v = (s: Score) => {
      const x = value(s);
      return x === null ? Number.POSITIVE_INFINITY : lowerIsBetter ? x : -x;
    };
    return (s: Score) => 1 + scores.filter((o) => v(o) < v(s)).length;
  };
  const latency = rankBy((s) => s.deliveryP95, true);
  // Robust: uptime first; recovery time breaks a tie.
  const robust = rankBy((s) => (s.uptime === null ? null : s.uptime * 1e6 - (s.recoveryS ?? 9999)), false);
  const status = rankBy((s) => s.statusRight, false);
  const throughput = rankBy((s) => s.taskS, true);
  return scores
    .map((s) => {
      const r = { connector: s.connector, latency: latency(s), robust: robust(s), status: status(s), throughput: throughput(s) };
      return { ...r, sum: r.latency + r.robust + r.status + r.throughput };
    })
    .sort((a, b) => a.sum - b.sum);
}

/** What the status chip should say at `t`, given the busy windows; null in the grace periods. */
export function expectedAt(t: number, windows: { from: number; to: number | null }[]): 'busy' | 'resting' | null {
  for (const w of windows) {
    if (t >= w.from + 10_000 && (w.to === null || t <= w.to)) return 'busy';
    if (w.to !== null && t > w.to && t < w.to + 60_000) return null; // a minute to settle
    if (t >= w.from && t < w.from + 10_000) return null; // ten seconds to start
  }
  return 'resting';
}

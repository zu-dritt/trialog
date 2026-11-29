import { describe, expect, it } from 'vitest';
import { table } from '../bakeoff/referee.ts';
import { expectedAt, percentile, planSlot, rank, score, type Observation } from '../bakeoff/score.ts';

const seeded = (seed: number) => () => {
  seed = (seed * 16807) % 2147483647;
  return (seed - 1) / 2147483646;
};

describe('the slot plan', () => {
  it('spreads 8 probes, apart from each other and from the turns and the drill', () => {
    const p = planSlot(40 * 60, { drill: true, random: seeded(7) });
    expect(p.probes).toHaveLength(8);
    for (let i = 1; i < p.probes.length; i++) expect(p.probes[i] - p.probes[i - 1]).toBeGreaterThanOrEqual(90);
    for (const t of p.probes) {
      expect(t < p.answerAt - 30 || t > p.answerAt + 180).toBe(true);
      expect(t < p.taskAt - 30 || t > p.taskAt + 600).toBe(true);
      expect(t < p.drillAt! - 30 || t > p.drillAt! + 240).toBe(true);
      expect(t).toBeLessThan(40 * 60 - 60);
    }
    expect(p.answerAt).toBe(288);
    expect(p.taskAt).toBe(840);
  });

  it('is the same plan for the same seed, so a slot can be replayed', () => {
    expect(planSlot(2400, { random: seeded(3) })).toEqual(planSlot(2400, { random: seeded(3) }));
  });
});

describe('what the chip should say', () => {
  const w = [{ from: 100_000, to: 200_000 }];
  it('busy during a turn, after a 10 s start; a minute to settle; then resting', () => {
    expect(expectedAt(50_000, w)).toBe('resting');
    expect(expectedAt(105_000, w)).toBeNull();
    expect(expectedAt(150_000, w)).toBe('busy');
    expect(expectedAt(230_000, w)).toBeNull();
    expect(expectedAt(300_000, w)).toBe('resting');
    expect(expectedAt(500_000, [{ from: 100_000, to: null }])).toBe('busy'); // still waiting for the reply
  });
});

describe('scores', () => {
  const t = (s: number) => new Date(Date.UTC(2026, 10, 29, 8, 0, s)).toISOString();
  const probe = (connector: string, id: number, read: number | null, pong: number | null): Observation => ({ kind: 'probe', slot: 'x', connector, id, sent: t(0), read: read === null ? null : t(read), pong: pong === null ? null : t(pong) });

  it('percentiles take the value at or above the share', () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 100], 95)).toBe(100);
    expect(percentile([], 50)).toBeNull();
  });

  it('counts a lost probe as 60 s, and checks the gates', () => {
    const obs: Observation[] = [
      probe('fast', 1, 1, 1), probe('fast', 2, 1, 1),
      ...Array.from({ length: 10 }, (_, i): Observation => ({ kind: 'beat', slot: 'x', connector: 'fast', at: t(i), heardAgoMs: 5000, word: 'resting' })),
      probe('slow', 3, 1, 1), probe('slow', 4, null, null),
      ...Array.from({ length: 10 }, (_, i): Observation => ({ kind: 'beat', slot: 'x', connector: 'slow', at: t(i), heardAgoMs: i === 0 ? 120_000 : 5000, word: 'resting' })),
    ];
    const [fast, slow] = score(obs);
    expect(fast).toMatchObject({ connector: 'fast', deliveryP95: 1, probesLost: 0, uptime: 100, gates: { deliveryP95Under2s: true, uptime99: true } });
    expect(slow).toMatchObject({ connector: 'slow', deliveryP95: 60, probesLost: 1, uptime: 90, gates: { deliveryP95Under2s: false, uptime99: false } });
  });

  it('ranks each metric and sums; lowest sum wins, equal values share a rank', () => {
    const obs: Observation[] = [];
    const add = (c: string, delivery: number, beatsAlive: number, statusRight: number, task: number) => {
      obs.push(probe(c, 1, delivery, delivery));
      for (let i = 0; i < 10; i++) obs.push({ kind: 'beat', slot: 'x', connector: c, at: t(i), heardAgoMs: i < beatsAlive ? 1000 : 999_999, word: 'resting' });
      for (let i = 0; i < 10; i++) obs.push({ kind: 'status', slot: 'x', connector: c, at: t(i), expect: 'resting', word: i < statusRight ? 'resting' : 'building' });
      obs.push({ kind: 'task', slot: 'x', connector: c, id: 9, sent: t(0), reply: t(task), replyText: 'ok' });
    };
    add('claude', 1, 10, 10, 50);
    add('grok', 2, 10, 9, 40);
    add('google', 3, 9, 10, 60);
    const r = rank(score(obs));
    expect(r.map((x) => [x.connector, x.latency, x.robust, x.status, x.throughput, x.sum])).toEqual([
      ['claude', 1, 1, 1, 2, 5],
      ['grok', 2, 1, 3, 1, 7],
      ['google', 3, 3, 1, 3, 10],
    ]);
    expect(table(score(obs))).toContain('| **claude** (1 slots) | 1 s / 1 s |');
  });

  it('a missing answer or task counts as the longest wait, not as nothing', () => {
    const [s] = score([
      { kind: 'answer', slot: 'a', connector: 'c', id: 1, sent: t(0), reply: t(5) },
      { kind: 'answer', slot: 'b', connector: 'c', id: 2, sent: t(0), reply: null },
      { kind: 'task', slot: 'a', connector: 'c', id: 3, sent: t(0), reply: null, replyText: null },
    ]);
    expect(s.answerS).toBe(302.5); // (5 + 600) / 2
    expect(s.taskS).toBe(1200);
  });

  it('the drill\'s planned downtime is not counted against uptime', () => {
    const obs: Observation[] = [{ kind: 'drill', slot: 'x', connector: 'c', killed: t(20), back: t(50) }];
    for (let i = 0; i < 60; i += 10) obs.push({ kind: 'beat', slot: 'x', connector: 'c', at: t(i), heardAgoMs: i >= 20 && i <= 50 ? 999_999 : 1000, word: 'resting' });
    expect(score(obs)[0].uptime).toBe(100);
    expect(score(obs)[0].recoveryS).toBe(30);
  });

  it('a drill that never came back counts as 10 minutes', () => {
    const [s] = score([{ kind: 'drill', slot: 'x', connector: 'c', killed: t(0), back: null }]);
    expect(s.recoveryS).toBe(600);
  });
});

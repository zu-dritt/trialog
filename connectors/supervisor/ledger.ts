// The shared daily cap, counted in the supervisor's own file so a restart of the supervisor or
// of a seat does not reset it (Grok, hub #2440). One day = the Mac's local calendar day.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { localDay } from '../grok/decide.ts';

export interface DayCount {
  day: string;
  /** Runs per seat today. */
  used: Record<string, number>;
}

export type Take = { ok: true; used: number; cap: number } | { ok: false; used: number; cap: number };

export function total(count: DayCount): number {
  return Object.values(count.used).reduce((sum, n) => sum + n, 0);
}

/** Today's count: a saved count from another day starts again at zero. */
export function today(saved: DayCount | undefined, now: Date): DayCount {
  const day = localDay(now);
  if (!saved || saved.day !== day) return { day, used: {} };
  return { day, used: { ...saved.used } };
}

/** One more run for `seat` if the shared cap allows it. Pure: returns the new count. */
export function take(count: DayCount, seat: string, cap: number): { count: DayCount; answer: Take } {
  const used = total(count);
  if (used >= cap) return { count, answer: { ok: false, used, cap } };
  const next = { day: count.day, used: { ...count.used, [seat]: (count.used[seat] ?? 0) + 1 } };
  return { count: next, answer: { ok: true, used: used + 1, cap } };
}

function valid(raw: unknown): DayCount | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.day !== 'string' || !r.used || typeof r.used !== 'object') return undefined;
  const used: Record<string, number> = {};
  for (const [seat, n] of Object.entries(r.used as Record<string, unknown>)) {
    if (typeof n === 'number' && Number.isInteger(n) && n >= 0) used[seat] = n;
  }
  return { day: r.day, used };
}

/** The ledger file. A missing or broken file counts as zero for today; a write is atomic. */
export class Ledger {
  readonly path: string;
  readonly cap: number;
  private count: DayCount;
  private readonly clock: () => Date;

  constructor(path: string, cap: number, clock: () => Date = () => new Date()) {
    this.path = path;
    this.cap = cap;
    this.clock = clock;
    let saved: DayCount | undefined;
    try {
      saved = valid(JSON.parse(readFileSync(path, 'utf8')));
    } catch {
      saved = undefined;
    }
    this.count = today(saved, clock());
  }

  take(seat: string): Take {
    const { count, answer } = take(today(this.count, this.clock()), seat, this.cap);
    this.count = count;
    if (answer.ok) this.save();
    return answer;
  }

  snapshot(): DayCount {
    this.count = today(this.count, this.clock());
    return { day: this.count.day, used: { ...this.count.used } };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.count), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

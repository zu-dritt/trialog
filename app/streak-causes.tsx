'use client';

// The retro panel: why each streak ended in the last 7 days, grouped by cause, one bar per cause
// with its count and the latest reason as written. GET /api/streak/breaks (lib/streak-causes.ts).
// Shown under the streak in the Guard panel, and on the phone (/m) in the Activity tab.
import { labelOf, type Participant } from '../lib/shared';
import type { BreakCause, BreaksByCause } from '../lib/streak-causes';

export const CAUSE_COLOURS: Record<BreakCause, string> = {
  guard: 'var(--color-decision)',
  deploy: 'var(--color-accent)',
  review: '#c792ea',
  ci: 'var(--color-bad)',
  other: 'var(--color-muted)',
};

/** The bars, busiest first; causes with no break are left out. Nothing at all says so. */
export function BreakCausesView({ report, participants = [] }: { report: BreaksByCause; participants?: readonly Participant[] }) {
  const groups = report.groups.filter((g) => g.count > 0);
  const top = Math.max(1, ...groups.map((g) => g.count));
  return (
    <section aria-label="Why streaks ended" className="grid gap-1.5">
      <div className="flex justify-between text-[11.5px] text-muted">
        <span className="font-semibold text-fg">Why streaks ended</span>
        <span data-breaks="total">{report.total} {report.total === 1 ? 'break' : 'breaks'} · {report.days} days</span>
      </div>
      {groups.length === 0 ? <p className="m-0 text-[11.5px] text-muted">No streak ended in the last {report.days} days. 🎉</p> : (
        <ul className="m-0 grid list-none gap-1.5 p-0">
          {groups.map((g) => {
            const latest = g.latest[0];
            return (
              <li key={g.cause} data-cause={g.cause} className="grid gap-0.5 text-[12px]">
                <div className="flex items-center gap-2">
                  <span className="w-24 shrink-0">{g.label}</span>
                  <span className="h-2 flex-1 overflow-hidden rounded-full bg-line" role="presentation">
                    <span className="block h-full rounded-full" style={{ width: `${Math.round((g.count / top) * 100)}%`, background: CAUSE_COLOURS[g.cause] }} />
                  </span>
                  <b className="w-6 text-right tabular-nums">{g.count}</b>
                </div>
                {latest && <span className="truncate text-[11px] text-muted" title={g.latest.map((e) => e.reason).join(' · ')}>«{latest.reason}» ({labelOf(latest.by, participants)})</span>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

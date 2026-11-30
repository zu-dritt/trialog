// The health report as GET /api/health gives it, read from the store and GitHub (lib/health.ts).
// Shared with GET /api/board, so both say the same thing about each agent.
import { repoOf } from '../app/links';
import { healthReport, type HealthReport } from './health';
import { MISSED_WAKE_SCAN } from './missed-wake';
import { loadRoster } from './participants';
import type { Flight, ParticipantStatus } from './shared';
import type { Merge } from './streak';
import type { Store } from './store';
import { cachedMerges, streakBase } from './streak';

export async function loadHealth(store: Store, now: number = Date.now()): Promise<{ report: HealthReport; flights: Flight[]; statuses: ParticipantStatus[]; merges: Merge[] }> {
  const repo = repoOf(process.env.TRIALOG_REPO);
  const [flights, statuses, merged, messages, reads] = await Promise.all([
    store.listFlights(),
    store.listStatuses(),
    repo ? cachedMerges(repo, streakBase()) : Promise.resolve({ merges: [], problem: null }),
    // The latest messages of every room, for missed wake-ups (lib/missed-wake.ts).
    store.list({ limit: MISSED_WAKE_SCAN, room: null }),
    store.listReads(null),
  ]);
  const wakes = await store.listWakes(messages.map((m) => m.id));
  const report = healthReport({ roster: loadRoster().participants, flights, statuses, merges: merged.merges, repo, now, wakes, messages, reads });
  return { report, flights, statuses, merges: merged.merges };
}

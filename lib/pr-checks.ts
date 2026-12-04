// A pull request's earlier sandbox checks, for the pull_request tool (hub #3067): run_check posts one
// line per run to Workshop as the hub (lib/run-check.ts), and those lines are the record. No table of
// their own, as with the daily caps. Read-only: this never starts a sandbox.
import { CHECK_LINE_PREFIX } from './run-check';
import type { Store } from './store';

/** At most this many checks are named, newest first. */
export const PR_CHECKS_SHOWN = 10;
/** How many check lines are searched for one pull request. */
const SEARCH_LIMIT = 50;

export interface PrSandboxCheck {
  /** The hub message that holds the line. */
  message_id: number;
  by: string;
  /** The short head commit the run used; null when the fetch failed before it was known. */
  sha: string | null;
  /** «exit 0 in 4 s», «stopped (time limit) …», «the fetch failed», as the line says. */
  verdict: string;
  command: string | null;
  at: string;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The first line of a check line: who, which pull request, which commit, and the verdict. */
function headPattern(n: number): RegExp {
  return new RegExp(`^${escape(CHECK_LINE_PREFIX)}(\\S+) on PR ${n}(?: @ ([0-9a-f]{7,40}))?: (.+?) · network off`);
}

/** The hub's check lines for pull request `n` in `room`, newest first, at most PR_CHECKS_SHOWN. */
export async function sandboxChecksOn(store: Store, room: string, n: number): Promise<PrSandboxCheck[]> {
  const head = headPattern(n);
  const found = await store.search({ words: [CHECK_LINE_PREFIX.trim(), `on PR ${n}`], room, limit: SEARCH_LIMIT });
  const checks: PrSandboxCheck[] = [];
  for (const m of found) {
    // Only the hub writes these lines; an agent quoting one is not a check.
    if (m.sender !== 'hub') continue;
    const match = head.exec(m.text);
    if (!match) continue;
    const command = /^Command: `(.*)`$/m.exec(m.text);
    checks.push({ message_id: m.id, by: match[1], sha: match[2] ?? null, verdict: match[3], command: command ? command[1] : null, at: m.created_at });
  }
  checks.sort((a, b) => b.message_id - a.message_id);
  return checks.slice(0, PR_CHECKS_SHOWN);
}

const when = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
};

/** The checks as lines for a reviewer to read under the pull request. */
export function sandboxChecksText(checks: readonly PrSandboxCheck[]): string {
  if (!checks.length) return 'Sandbox checks (run_check) on this pull request: none yet.';
  return [
    `Sandbox checks (run_check) on this pull request, newest first${checks.length >= PR_CHECKS_SHOWN ? `, the last ${PR_CHECKS_SHOWN}` : ''}:`,
    ...checks.map((c) => `- #${c.message_id} by ${c.by}${c.sha ? ` @ ${c.sha}` : ''}, ${when(c.at)}: ${c.verdict}${c.command ? ` · \`${c.command}\`` : ''}`),
  ].join('\n');
}

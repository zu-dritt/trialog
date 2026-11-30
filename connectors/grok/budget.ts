// The shared daily cap. Several seats (google, google-desk-1, …) run on one Vertex AI bill, so
// before each run a seat asks the seat supervisor on this Mac whether one more run fits. Each
// seat keeps its own GROK_RUNS_PER_DAY as well; this is the cap across all of them (hub #2432).
// Without GROK_BUDGET_URL nothing here is used and the connector behaves as before.
//
// The answer only ever comes from 127.0.0.1. The key is read from a file, never from the
// environment, so it does not reach the agent process.

/** How long one question may take. The supervisor is local; a slow answer means something is wrong. */
export const BUDGET_TIMEOUT_MS = 3_000;
/** After an unreachable supervisor, ask again this much later. The message stays queued. */
export const BUDGET_RETRY_MS = 30_000;

export type BudgetAnswer =
  | { ok: true }
  | { ok: false; reason: 'cap'; used: number; cap: number }
  | { ok: false; reason: 'unreachable' };

/** Only plain http on the loopback address, with a port. Anything else is refused at start. */
export function budgetUrlAllowed(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '' && !url.username && !url.password;
}

/**
 * Asks for one run. `200 {"ok":true}` is a yes; `429 {"used":n,"cap":m}` means the shared cap is
 * reached for today. Anything else, a timeout or a network error, is «unreachable»: the run does
 * not start (fail closed), and the caller asks again later.
 */
export async function askBudget(
  url: string,
  key: string,
  seat: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = BUDGET_TIMEOUT_MS,
): Promise<BudgetAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Budget-Key': key },
      body: JSON.stringify({ seat }),
      signal: controller.signal,
      redirect: 'manual',
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 200 && body.ok === true) return { ok: true };
    if (res.status === 429) {
      const used = Number(body.used);
      const cap = Number(body.cap);
      if (Number.isFinite(used) && Number.isFinite(cap)) return { ok: false, reason: 'cap', used, cap };
    }
    return { ok: false, reason: 'unreachable' };
  } catch {
    return { ok: false, reason: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

/** Posted once a day to the asker when the shared cap stops a run. */
export function sharedCapNote(cap: number): string {
  return `All Google seats together have used today's ${cap} runs, so I'll answer after midnight. The message is read and kept.`;
}

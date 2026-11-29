// Errors to Sentry, when BRIDGE_SENTRY_DSN is set: one event per error, through Sentry's envelope
// endpoint, without the SDK. Best effort: a failure here never stops the bridge.
import { randomUUID } from 'node:crypto';

/** The envelope address and auth header for a DSN like https://<key>@<host>/<project>, or null. */
export function sentryTarget(dsn: string): { url: string; auth: string } | null {
  try {
    const u = new URL(dsn);
    const project = u.pathname.replace(/^\/+|\/+$/g, '');
    if (!u.username || !project) return null;
    return {
      url: `${u.protocol}//${u.host}/api/${project}/envelope/`,
      auth: `Sentry sentry_version=7, sentry_client=trialog-bridge/1, sentry_key=${u.username}`,
    };
  } catch {
    return null;
  }
}

export function reportError(dsn: string | null, error: Error, tags: Record<string, string>): void {
  if (!dsn) return;
  const target = sentryTarget(dsn);
  if (!target) return;
  const eventId = randomUUID().replace(/-/g, '');
  const event = {
    event_id: eventId,
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'error',
    logger: 'trialog-bridge',
    tags,
    exception: { values: [{ type: error.name, value: error.message }] },
  };
  const body = `${JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString() })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(event)}\n`;
  void fetch(target.url, { method: 'POST', headers: { 'Content-Type': 'application/x-sentry-envelope', 'X-Sentry-Auth': target.auth }, body, signal: AbortSignal.timeout(5000) }).catch(() => {});
}

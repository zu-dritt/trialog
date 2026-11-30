// Which hub this is, at a glance (playground #1668–#1670): a small label next to «Trialog» in the
// header, the same in the browser, the iPhone app and screenshots. Worked out from the address, so
// a setting missed at deploy time can't quietly drop it (Grok's point); TRIALOG_ENV_LABEL
// overrides it. The demo hub has its own banner and gets no label.

export type EnvTone = 'live' | 'test';
export interface EnvLabel { text: string; tone: EnvTone }

/** The label for a hub at `host`, or null for none. `override`: TRIALOG_ENV_LABEL («-» turns it off). */
export function envLabelFor(host: string, override: string = ''): EnvLabel | null {
  const set = override.trim();
  if (set === '-') return null;
  if (set) return { text: set.slice(0, 20), tone: /^live$/i.test(set) ? 'live' : 'test' };
  const h = host.toLowerCase();
  if (h.includes('-git-playground-')) return { text: 'Playground', tone: 'test' };
  if (h.includes('-git-test-')) return { text: 'Live', tone: 'live' };
  if (h === 'localhost' || h === '127.0.0.1' || h.endsWith('.localhost')) return { text: 'Local', tone: 'test' };
  return null;
}

/** The override, fixed at build time (next.config.ts passes it in). */
export const ENV_LABEL_OVERRIDE: string = process.env.TRIALOG_ENV_LABEL || '';

/** The hub's name in the browser tab. `HUB_NAME` tells deployments apart, e.g. «Trialog Playground». */
export function hubName(env: Record<string, string | undefined> = process.env): string {
  return env.HUB_NAME?.trim().slice(0, 60) || 'Trialog';
}

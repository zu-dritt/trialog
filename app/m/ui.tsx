'use client';

// Shared pieces of the phone app (/m): the API call with the token, agent colours, haptics through
// the native shell, and the small building blocks every tab uses.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { nativeBridge } from '../dictation';

export type ApiFn = (path: string, options?: RequestInit) => Promise<Response>;

/** fetch with the token; throws with the server's own message on an error status. */
export function makeApi(token: string, onUnauthorized: () => void): ApiFn {
  return async (path, options = {}) => {
    const res = await fetch(path, { ...options, headers: { ...(options.headers ?? {}), Authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (res.status === 401) { onUnauthorized(); throw new Error('unauthorized'); }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `The hub answered ${res.status}`);
    }
    return res;
  };
}

/** GET a JSON path every `everyMs` while the page is visible, and at once when it comes back into view. `reload` asks again now. A null path pauses it and keeps the last data. */
export function usePoll<T>(api: ApiFn, path: string | null, everyMs = 15_000): { data: T | null; error: string; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    if (!path) return undefined;
    let alive = true;
    const run = async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        const res = await api(path);
        const json = (await res.json()) as T;
        if (alive) { setData(json); setError(''); }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void run();
    const timer = setInterval(run, everyMs);
    const onVisible = () => { if (document.visibilityState === 'visible') void run(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive = false; clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [api, path, everyMs, tick]);
  return { data, error, reload };
}

export type HapticStyle = 'success' | 'light' | 'warning';

/** In a browser that can vibrate (Android Chrome; Safari cannot): a short buzz per kind, in ms on and off. */
export const VIBRATION: Readonly<Record<HapticStyle, number | number[]>> = { light: 10, success: [12, 60, 12], warning: [30, 80, 30] };

/**
 * A tap of the phone on a send, an Agree or Object, a vote or a move (card rm_15ec51f758f911b4,
 * slice 2). In the iPhone app through its bridge (ios/Trialog/HubView.swift, «haptic»), which plays
 * the system's success, warning or light feedback; in a browser that can vibrate, a short buzz; else
 * nothing. Says which it used, for tests.
 */
export function haptic(style: HapticStyle = 'light', where: { bridge?: { postMessage: (m: unknown) => void } | null; vibrate?: ((pattern: number | number[]) => boolean) | null } = {
  bridge: nativeBridge(),
  vibrate: typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function' ? navigator.vibrate.bind(navigator) : null,
}): 'app' | 'vibrate' | 'none' {
  if (where.bridge) { where.bridge.postMessage({ type: 'haptic', style }); return 'app'; }
  // A browser may refuse (no tap yet on the page, or vibration turned off); that is no error.
  if (where.vibrate) { try { if (where.vibrate(VIBRATION[style])) return 'vibrate'; } catch { /* no buzz */ } }
  return 'none';
}

/**
 * Copies text: the clipboard, or, where a browser or the app's web view refuses it, a hidden field
 * selected and copied. False when both say no.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* try the older way */ }
  try {
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    const copied = document.execCommand('copy');
    field.remove();
    return copied;
  } catch {
    return false;
  }
}

export const AGENT_COLOUR: Record<string, string> = { claude: '#e59266', grok: '#c4c9d1', google: '#5fc394' };
export const colourOf = (name: string | null | undefined): string => (name && AGENT_COLOUR[name]) || 'var(--color-accent)';

export function Dot({ colour, className = '' }: { colour: string; className?: string }) {
  return <span aria-hidden="true" className={`inline-block h-2 w-2 flex-none rounded-full ${className}`} style={{ background: colour }} />;
}

export function Title({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 pt-1">
      <h1 className="m-0 text-[22px] font-extrabold tracking-tight">{children}</h1>
      {aside ? <span className="text-[11.5px] uppercase tracking-wider text-muted">{aside}</span> : null}
    </div>
  );
}

export function Section({ children }: { children: ReactNode }) {
  return <h2 className="m-0 mt-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">{children}</h2>;
}

export function Card({ children, tone, className = '', onClick }: { children: ReactNode; tone?: 'block'; className?: string; onClick?: () => void }) {
  const base = `grid gap-1.5 rounded-2xl border bg-panel px-3 py-2.5 text-[13.5px] ${tone === 'block' ? 'border-bad shadow-[inset_3px_0_0_var(--color-bad)]' : 'border-line'} ${className}`;
  return onClick
    ? <button type="button" onClick={onClick} className={`${base} w-full cursor-pointer text-left text-fg`}>{children}</button>
    : <div className={base}>{children}</div>;
}

export function Btn({ children, primary, onClick, disabled, label }: { children: ReactNode; primary?: boolean; onClick?: () => void; disabled?: boolean; label?: string }) {
  return (
    <button type="button" aria-label={label} disabled={disabled} onClick={onClick}
      className={`min-h-11 flex-1 cursor-pointer rounded-xl border px-3 text-[14px] font-semibold disabled:opacity-50 ${primary ? 'border-accent bg-accent text-bg' : 'border-line bg-transparent text-fg'}`}>
      {children}
    </button>
  );
}

export function Notice({ text }: { text: string }) {
  return text ? <p role="status" className="m-0 rounded-xl border border-bad/50 px-3 py-2 text-[12.5px] text-bad">{text}</p> : null;
}

/** A full-height screen that opens over a tab, with a back button. */
export function Sheet({ title, onClose, children, aside }: { title: ReactNode; onClose: () => void; children: ReactNode; aside?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-label={typeof title === 'string' ? title : undefined}
      className="fixed inset-0 z-30 flex flex-col bg-bg outline-none" style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)', paddingLeft: 'env(safe-area-inset-left)', paddingRight: 'env(safe-area-inset-right)' }}>
      <div className="flex items-center gap-2 border-b border-line px-2 py-1">
        <button type="button" onClick={onClose} className="min-h-11 min-w-11 cursor-pointer border-0 bg-transparent text-[15px] text-accent">‹ Back</button>
        <b className="flex-1 truncate text-[16px]">{title}</b>
        {aside ? <span className="pr-2 text-[11.5px] uppercase tracking-wider text-muted">{aside}</span> : null}
      </div>
      <div className="grid flex-1 content-start gap-2.5 overflow-y-auto px-3 py-3">{children}</div>
    </div>
  );
}


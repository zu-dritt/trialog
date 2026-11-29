'use client';

// The small «Playground» / «Live» label next to «Trialog» (lib/env-label.ts).
import { useEffect, useState } from 'react';
import { ENV_LABEL_OVERRIDE, envLabelFor, type EnvLabel } from '../lib/env-label';

export function EnvBadgeView({ label }: { label: EnvLabel | null }) {
  if (!label) return null;
  const style = label.tone === 'live'
    ? 'border-[#3fb950]/60 bg-[#3fb950]/15 text-[#56d364]'
    : 'border-[#d29922]/60 bg-[#d29922]/15 text-[#e3b341]';
  return (
    <span data-env={label.tone} title={label.tone === 'live' ? 'This is the live hub' : `This is the ${label.text.toLowerCase()} hub, not the live one`}
      className={`flex-none rounded-full border px-2 py-px text-[11px] font-semibold uppercase tracking-wide ${style}`}>{label.text}</span>
  );
}

/** Reads the address after the page has loaded, so the server's first render and the page agree. */
export function EnvBadge() {
  const [label, setLabel] = useState<EnvLabel | null>(null);
  useEffect(() => { setLabel(envLabelFor(window.location.hostname, ENV_LABEL_OVERRIDE)); }, []);
  return <EnvBadgeView label={label} />;
}

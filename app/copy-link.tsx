'use client';

// «Link» on a message (card rm_15ec51f758f911b4, slice 1): copies the address that opens the hub at
// that message, in its room, loading older messages when it is further back (app/page.tsx, ?msg=).
import { useEffect, useRef, useState } from 'react';
import { messagePermalink } from './links';

type Copy = (text: string) => Promise<void>;
/**
 * The clipboard, or, where a browser or web view refuses it (no permission, no https), the older way:
 * a hidden field, selected and copied. Throws when both say no.
 */
const clipboard: Copy = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch { /* try the older way */ }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) throw new Error('The browser did not copy.');
};

/** Copies a message's link; «failed» when there is no clipboard (a page not on https, or a browser that said no). */
export async function copyMessageLink(copy: Copy, origin: string, id: number): Promise<'copied' | 'failed'> {
  try {
    await copy(messagePermalink(origin, id));
    return 'copied';
  } catch {
    return 'failed';
  }
}

/** How long «Copied» stays before the button says «Link» again. */
export const COPIED_MS = 1500;

export function CopyLinkButton({ messageId, className, origin, copy = clipboard }: {
  messageId: number;
  className: string;
  /** The hub's address; the page's own origin when left out. */
  origin?: string;
  copy?: Copy;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const link = () => messagePermalink(origin ?? window.location.origin, messageId);
  const label = state === 'failed' ? `Could not copy. The link is ${link()}` : `Copy a link to message #${messageId}`;
  const onClick = async () => {
    // Failed: the title shows the link, so it can still be copied by hand.
    setState(await copyMessageLink(copy, origin ?? window.location.origin, messageId));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), COPIED_MS);
  };
  return (
    <button type="button" aria-label={state === 'copied' ? `Link to message #${messageId} copied` : label} title={label} onClick={() => void onClick()} className={className}>
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Not copied' : 'Link'}
    </button>
  );
}

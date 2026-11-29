'use client';

// Speaking into the phone app: Apple's speech recognition through the native shell when the page
// runs in the iPhone app (app/dictation.ts), else the browser's own Web Speech API where it has one
// (Safari, Chrome). `available` is false when neither is there; the screens then offer typing.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useDictation, withSpoken } from '../dictation';

type Recognition = {
  lang: string; continuous: boolean; interimResults: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void;
};
type RecognitionCtor = new () => Recognition;

function webSpeech(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function useSpeech(draft: string, onText: (text: string) => void, hints: readonly string[] = []): {
  available: boolean; listening: boolean; error: string; toggle: () => void; via: 'app' | 'browser' | null;
} {
  const native = useDictation(draft, onText, hints);
  const [browser, setBrowser] = useState(false);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState('');
  const rec = useRef<Recognition | null>(null);
  const before = useRef('');
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  useEffect(() => { setBrowser(!!webSpeech()); }, []);
  // Leaving the screen stops listening; the handlers go first, so nothing updates a screen that is gone.
  useEffect(() => () => {
    const r = rec.current;
    if (!r) return;
    r.onresult = null; r.onerror = null; r.onend = null;
    rec.current = null;
    r.stop();
  }, []);

  const toggle = useCallback(() => {
    if (rec.current) { rec.current.stop(); return; }
    const Ctor = webSpeech();
    if (!Ctor) return;
    const r = new Ctor();
    r.lang = navigator.language || 'en-US';
    r.continuous = true;
    r.interimResults = true;
    before.current = draftRef.current;
    r.onresult = (e) => {
      // Each chunk may come with its own leading or trailing space: trimmed, so the words join with one.
      const said = Array.from(e.results).map((x) => (x[0]?.transcript ?? '').trim()).filter(Boolean).join(' ');
      onTextRef.current(withSpoken(before.current, said));
    };
    r.onerror = (e) => setError(e.error === 'not-allowed' ? 'The microphone is off for this page.' : `Speech stopped: ${e.error}`);
    r.onend = () => { rec.current = null; setListening(false); };
    rec.current = r;
    setError('');
    setListening(true);
    try {
      r.start();
    } catch (e) {
      // Refused at once (already started elsewhere, no permission): not listening after all.
      rec.current = null;
      setListening(false);
      setError(`Speech could not start: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  if (native.available) return { ...native, via: 'app' };
  return { available: browser, listening, error, toggle, via: browser ? 'browser' : null };
}

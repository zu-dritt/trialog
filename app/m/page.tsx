'use client';

// The phone-first Trialog (/m): four tabs (Needs me, Chat, Roadmap, Activity) and screens that open
// over them (a decision, voice, search, paging). The iPhone app's web view can open this page; a
// phone's browser can too. The address says where you are (?tab=, ?screen=, ?msg=), so a link opens
// the exact message and Back works. The token is the hub page's own (localStorage «collabHubToken»),
// which the iPhone app hands over from the Keychain.
//
// All four tabs and the decision screen are built; the other screens (voice, search, paging) arrive
// in their own pull requests and until then show a plain «coming» note with a way to the full hub page.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '../../lib/core';
import { labelOf, type Participant } from '../../lib/shared';
import { DEMO_BUILD, DEMO_PARTICIPANTS } from '../../lib/demo';
import { closeStep, historyStep, phoneHref, phoneRoute, type Answered, type PhoneScreen, type PhoneTab } from '../../lib/phone';
import { REPO } from '../links';
import { Notice, Sheet, makeApi } from './ui';
import { VoiceScreen } from './voice';
import { SearchScreen } from './search';
import { NeedsMe } from './needs-me';
import { DecisionScreen } from './decision';
import { Chat, type PickedImage } from './chat';
import { RoadmapTab } from './roadmap';
import { ActivityTab } from './activity';
import { PagingScreen } from './paging';

const TOKEN_KEY = 'collabHubToken';

const TABS: { id: PhoneTab; icon: string; label: string }[] = [
  { id: 'needs', icon: '◉', label: 'Needs me' },
  { id: 'chat', icon: '✉', label: 'Chat' },
  { id: 'roadmap', icon: '▤', label: 'Roadmap' },
  { id: 'activity', icon: '◔', label: 'Activity' },
];

/** How long a close waits for the browser's popstate before it lets queued taps through anyway. */
const BACK_TIMEOUT_MS = 600;

type Place = { tab: PhoneTab; screen: PhoneScreen | null; msg: number | null };

const SCREEN_TITLE: Record<Exclude<PhoneScreen['kind'], 'decision'>, string> = { voice: 'Voice', search: 'Search', paging: 'Paging' };

/** Clear of the notch, the home bar and, in landscape, the rounded sides. `px-5` stays the least. */
const INSETS = {
  paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)',
  paddingLeft: 'max(1.25rem, env(safe-area-inset-left))', paddingRight: 'max(1.25rem, env(safe-area-inset-right))',
} as const;

function SignIn({ onToken, refused }: { onToken: (t: string) => void; refused: boolean }) {
  const [value, setValue] = useState('');
  return (
    <main className="grid min-h-dvh content-center gap-3 px-5" style={INSETS}>
      <h1 className="m-0 text-[28px] font-extrabold">Trialog</h1>
      <p className="m-0 text-muted">Orchestrate from your pocket. Paste your token to sign in.</p>
      {refused ? <p role="alert" className="m-0 text-bad">The hub turned that token down.</p> : null}
      {DEMO_BUILD ? DEMO_PARTICIPANTS.map((p) => (
        <button key={p.name} type="button" onClick={() => onToken(p.token)} className="min-h-12 cursor-pointer rounded-xl border border-accent bg-transparent text-[15px] font-semibold text-accent">Sign in as {p.label}</button>
      )) : null}
      {/* 16 px, or iOS zooms the page when the field gets focus. No autocorrect or capitals: a token is exact. */}
      <input aria-label="Token" type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Token"
        autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false}
        className="min-h-12 rounded-xl border border-line bg-panel px-3 text-[16px] text-fg" />
      <button type="button" disabled={value.trim().length < 16} onClick={() => onToken(value.trim())} className="min-h-12 cursor-pointer rounded-xl border-0 bg-accent text-[15px] font-semibold text-bg disabled:opacity-50">Sign in</button>
    </main>
  );
}

/** What a tab or screen shows until its own pull request lands. */
function Coming({ what, hub, hubLabel }: { what: string; hub: string; hubLabel: string }) {
  return (
    <div className="grid gap-2 rounded-2xl border border-dashed border-line px-3 py-4 text-[13.5px] text-muted">
      <span>{what} is coming to the phone app.</span>
      <a href={hub} className="justify-self-start text-accent">{hubLabel} →</a>
    </div>
  );
}

export default function PhonePage() {
  const [token, setToken] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [me, setMe] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [answered, setAnswered] = useState<Answered[]>([]);
  const [failed, setFailed] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [tab, setTab] = useState<PhoneTab>('needs');
  const [screen, setScreen] = useState<PhoneScreen | null>(null);
  const [msg, setMsg] = useState<number | null>(null);
  // The message being written and who it is for: kept here, so they survive a switch of tab.
  const [draft, setDraft] = useState('');
  // Counts up to make the chat load again at once (after a voice message was sent).
  const [reload, setReload] = useState(0);
  const [to, setTo] = useState<string | null>(null);
  // Images picked for the next message, kept here with the draft: leaving the Chat tab doesn't drop them.
  const [picked, setPicked] = useState<PickedImage[]>([]);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  // Their object URLs are freed when the phone app itself goes away.
  useEffect(() => () => { pickedRef.current.forEach((p) => URL.revokeObjectURL(p.url)); }, []);

  // Where the page is, also as a ref, so a navigation queued behind a close starts from the right place.
  const place = useRef<Place>({ tab: 'needs', screen: null, msg: null });
  const show = useCallback((p: Place) => { place.current = p; setTab(p.tab); setScreen(p.screen); setMsg(p.msg); }, []);
  // While a close waits for its popstate, the taps made meanwhile wait here and run after it.
  const backing = useRef<(() => void)[] | null>(null);
  const backTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushBacking = useCallback(() => {
    if (backTimer.current) { clearTimeout(backTimer.current); backTimer.current = null; }
    const queued = backing.current; backing.current = null; queued?.forEach((f) => f());
  }, []);

  useEffect(() => {
    setToken(localStorage.getItem(TOKEN_KEY) || '');
    const onPop = () => { show(phoneRoute(window.location.search)); flushBacking(); };
    show(phoneRoute(window.location.search));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [show, flushBacking]);

  const navigate = useCallback((next: Partial<Place>) => {
    const cur = place.current;
    const t = next.tab ?? cur.tab;
    const s = next.screen === undefined ? cur.screen : next.screen;
    const m = next.msg === undefined ? (t === 'chat' ? cur.msg : null) : next.msg;
    const href = phoneHref(t, s, m);
    // The same place again (a tab tapped twice) adds no entry. A screen opened from a screen takes its
    // entry and keeps its mark, so one close is enough and a linked screen still closes in place.
    if (href !== window.location.pathname + window.location.search) {
      const step = historyStep(cur.screen, s, window.history.state);
      if (step.how === 'replace') window.history.replaceState(step.state, '', href);
      else window.history.pushState(step.state, '', href);
    }
    show({ tab: t, screen: s, msg: m });
  }, [show]);
  const go = useCallback((next: Partial<Place>) => {
    if (backing.current) backing.current.push(() => navigate(next));
    else navigate(next);
  }, [navigate]);
  // A screen this page opened goes back in history, so its entry doesn't stay behind as a twin. The
  // popstate comes later: taps made before it wait (above), or it would undo them. A screen opened
  // by a link (no entry of ours to go back over) just drops it from the address.
  const close = useCallback(() => {
    const cur = place.current;
    if (backing.current || !cur.screen) return;
    if (closeStep(window.history.state) === 'back') {
      backing.current = [];
      show({ ...cur, screen: null });
      window.history.back();
      backTimer.current = setTimeout(flushBacking, BACK_TIMEOUT_MS);
    } else {
      window.history.replaceState(null, '', phoneHref(cur.tab, null, cur.msg));
      show({ ...cur, screen: null });
    }
  }, [show, flushBacking]);

  const unauthorized = useCallback(() => { localStorage.removeItem(TOKEN_KEY); setRefused(true); setToken(''); setMe(null); }, []);
  const api = useMemo(() => makeApi(token ?? '', unauthorized), [token, unauthorized]);

  useEffect(() => {
    if (!token) return;
    setFailed('');
    api('/api/participants').then((r) => r.json()).then(
      (j: { me: string; participants: Participant[] }) => { setMe(j.me); setParticipants(j.participants); },
      (e: unknown) => { const text = e instanceof Error ? e.message : String(e); if (text !== 'unauthorized') setFailed(text); },
    );
  }, [api, token, attempt]);

  if (token === null) return null;
  if (!token) return <SignIn refused={refused} onToken={(t) => { localStorage.setItem(TOKEN_KEY, t); setRefused(false); setToken(t); }} />;
  if (!me) {
    return (
      <main className="grid min-h-dvh content-center gap-3 px-5 text-muted" style={INSETS}>
        {failed ? (
          <>
            <Notice text={`Could not reach the hub: ${failed}`} />
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className="min-h-12 cursor-pointer rounded-xl border border-line bg-transparent text-[15px] text-fg">Try again</button>
          </>
        ) : <p className="m-0 text-center">Connecting…</p>}
      </main>
    );
  }

  const openMessage = (id: number) => go({ tab: 'chat', screen: null, msg: id });
  const openDecision = (id: string) => go({ screen: { kind: 'decision', id } });
  const toLabel = to ? labelOf(to, participants) : 'everyone';
  const hints = participants.flatMap((pt) => [pt.name, labelOf(pt.name, participants)]);
  const onAnswered = (settled: Answered[]) => setAnswered((a) => [...a, ...settled]);

  return (
    <div className="flex h-dvh flex-col bg-bg text-fg" style={{ paddingTop: 'env(safe-area-inset-top)', paddingLeft: 'env(safe-area-inset-left)', paddingRight: 'env(safe-area-inset-right)' }}>
      {/* The chat scrolls its own list and keeps its message bar at the bottom; the other tabs scroll as a page. */}
      <main className={`min-h-0 flex-1 ${tab === 'chat' ? '' : 'grid content-start gap-3 overflow-y-auto px-3 pb-4'}`}>
        {tab === 'needs' ? (
          <NeedsMe api={api} me={me} participants={participants} answered={answered} onAnswered={onAnswered} paused={!!screen}
            onOpenDecision={openDecision} onOpenMessage={openMessage} onOpenTab={(t) => go({ tab: t, screen: null })} />
        ) : tab === 'chat' ? (
          <Chat api={api} token={token} me={me} participants={participants} focus={msg} onUnauthorized={unauthorized}
            draft={draft} setDraft={setDraft} to={to} setTo={setTo} picked={picked} setPicked={setPicked} onOpenDecision={openDecision} reload={reload}
            onVoice={() => go({ screen: { kind: 'voice' } })} onSearch={() => go({ screen: { kind: 'search' } })} />
        ) : tab === 'roadmap' ? (
          <RoadmapTab api={api} repo={REPO} onVoice={() => go({ tab: 'chat', screen: { kind: 'voice' } })} />
        ) : (
          <ActivityTab api={api} repo={REPO} onPaging={() => go({ screen: { kind: 'paging' } })} />
        )}
      </main>

      <nav aria-label="Tabs" className="grid grid-cols-4 border-t border-line bg-panel pt-1.5 text-center text-[10.5px]" style={{ paddingBottom: 'max(10px, env(safe-area-inset-bottom))' }}>
        {TABS.map((t) => (
          <button key={t.id} type="button" aria-current={tab === t.id ? 'page' : undefined} onClick={() => go({ tab: t.id, screen: null, msg: null })}
            className={`min-h-11 cursor-pointer border-0 bg-transparent ${tab === t.id ? 'font-semibold text-accent' : 'text-muted'}`}>
            <i aria-hidden="true" className="block text-[18px] not-italic leading-tight">{t.icon}</i>{t.label}
          </button>
        ))}
      </nav>

      {screen?.kind === 'decision' ? (
        // A key per decision: what was typed or sent on one card never carries over to the next.
        <DecisionScreen key={screen.id} api={api} me={me} participants={participants} id={screen.id} answered={answered} onClose={close} onAnswered={onAnswered}
          onOpenMessage={openMessage} onOpenDecision={openDecision} />
      ) : screen?.kind === 'paging' ? (
        <PagingScreen api={api} onClose={close} />
      ) : screen?.kind === 'voice' ? (
        <VoiceScreen api={api} to={to} toLabel={toLabel} hints={hints} start={draft} onClose={close}
          onLeave={setDraft}
          // Close first (steps back over the voice entry), so Back after sending doesn't reopen it. No
          // message to jump to: the chat may not have it yet, so it reloads at once and ends at the newest.
          onSent={() => { setDraft(''); setReload((n) => n + 1); close(); go({ tab: 'chat', screen: null, msg: null }); }} />
      ) : screen?.kind === 'search' ? (
        <SearchScreen api={api} participants={participants} onClose={close} onOpenMessage={openMessage} />
      ) : screen ? (
        <Sheet title={SCREEN_TITLE[screen.kind]} onClose={close}>
          <Coming what={SCREEN_TITLE[screen.kind]} hub="/" hubLabel="Open the full hub" />
        </Sheet>
      ) : null}
    </div>
  );
}

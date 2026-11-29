'use client';

// The phone-first Trialog (/m): four tabs (Needs me, Chat, Roadmap, Activity) and screens that open
// over them (a decision, voice, search, paging). The iPhone app's web view can open this page; a
// phone's browser can too. The address says where you are (?tab=, ?screen=, ?msg=), so a link opens
// the exact message and Back works. The token is the hub page's own (localStorage «collabHubToken»),
// which the iPhone app hands over from the Keychain.
//
// «Needs me» and the decision screen are built; every other tab and screen arrives in its own pull
// request and until then shows a plain «coming» note with a way to the same place on the full hub page.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Participant } from '../../lib/shared';
import { DEMO_BUILD, DEMO_PARTICIPANTS } from '../../lib/demo';
import { hubMessageHref, phoneHref, phoneRoute, type Answered, type PhoneScreen, type PhoneTab } from '../../lib/phone';
import { Notice, Sheet, Title, makeApi } from './ui';
import { NeedsMe } from './needs-me';
import { DecisionScreen } from './decision';

const TOKEN_KEY = 'collabHubToken';

const TABS: { id: PhoneTab; icon: string; label: string; hub: string }[] = [
  { id: 'needs', icon: '◉', label: 'Needs me', hub: '/' },
  { id: 'chat', icon: '✉', label: 'Chat', hub: '/' },
  { id: 'roadmap', icon: '▤', label: 'Roadmap', hub: '/roadmap' },
  { id: 'activity', icon: '◔', label: 'Activity', hub: '/' },
];

const SCREEN_TITLE: Record<Exclude<PhoneScreen['kind'], 'decision'>, string> = { voice: 'Voice', search: 'Search', paging: 'Paging' };

function SignIn({ onToken, refused }: { onToken: (t: string) => void; refused: boolean }) {
  const [value, setValue] = useState('');
  return (
    <main className="grid min-h-dvh content-center gap-3 px-5" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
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

  useEffect(() => {
    setToken(localStorage.getItem(TOKEN_KEY) || '');
    const read = () => { const r = phoneRoute(window.location.search); setTab(r.tab); setScreen(r.screen); setMsg(r.msg); };
    read();
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, []);

  const go = useCallback((next: { tab?: PhoneTab; screen?: PhoneScreen | null; msg?: number | null }) => {
    const t = next.tab ?? tab;
    const s = next.screen === undefined ? screen : next.screen;
    const m = next.msg === undefined ? (t === 'chat' ? msg : null) : next.msg;
    window.history.pushState(null, '', phoneHref(t, s, m));
    setTab(t); setScreen(s); setMsg(m);
  }, [tab, screen, msg]);
  // Closing a screen replaces the address at once. history.back() would land later (popstate) and undo a tab tapped in between.
  const close = useCallback(() => {
    window.history.replaceState(null, '', phoneHref(tab, null, msg));
    setScreen(null);
  }, [tab, msg]);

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
      <main className="grid min-h-dvh content-center gap-3 px-5 text-muted">
        {failed ? (
          <>
            <Notice text={`Could not reach the hub: ${failed}`} />
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className="min-h-12 cursor-pointer rounded-xl border border-line bg-transparent text-[15px] text-fg">Try again</button>
          </>
        ) : <p className="m-0 text-center">Connecting…</p>}
      </main>
    );
  }

  const current = TABS.find((t) => t.id === tab) ?? TABS[0];
  const openMessage = (id: number) => go({ tab: 'chat', screen: null, msg: id });
  const openDecision = (id: string) => go({ screen: { kind: 'decision', id } });
  const onAnswered = (settled: Answered[]) => setAnswered((a) => [...a, ...settled]);

  return (
    <div className="flex h-dvh flex-col bg-bg text-fg" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
      <main className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto px-3 pb-4">
        {tab === 'needs' ? (
          <NeedsMe api={api} me={me} participants={participants} answered={answered} onAnswered={onAnswered}
            onOpenDecision={openDecision} onOpenMessage={openMessage} onOpenTab={(t) => go({ tab: t, screen: null })} />
        ) : <Title>{current.label}</Title>}
        {tab === 'needs' ? null : tab === 'chat' && msg ? (
          <Coming what={`The chat, opened at message #${msg},`} hub={hubMessageHref(msg)} hubLabel={`Open #${msg} on the full hub`} />
        ) : (
          <Coming what={`The ${current.label.toLowerCase()}`} hub={current.hub} hubLabel="Open the full hub" />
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
        <DecisionScreen api={api} me={me} participants={participants} id={screen.id} onClose={close} onAnswered={onAnswered}
          onOpenMessage={openMessage} onOpenDecision={openDecision} />
      ) : screen ? (
        <Sheet title={SCREEN_TITLE[screen.kind]} onClose={close}>
          <Coming what={SCREEN_TITLE[screen.kind]} hub="/" hubLabel="Open the full hub" />
        </Sheet>
      ) : null}
    </div>
  );
}

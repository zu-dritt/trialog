'use client';

// The phone-first Trialog (/m): four tabs (Needs me, Chat, Roadmap, Activity) and screens that open
// over them (a decision, voice, search, paging, the native stand-ins). The iPhone app's web view
// opens this page; a phone's browser can too. The address says where you are (?tab=, ?screen=,
// ?msg=), so a link opens the exact message and Back works. The token is the hub page's own
// (localStorage «collabHubToken»), which the iPhone app hands over from the Keychain.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Message } from '../../lib/core';
import type { Participant } from '../../lib/shared';
import { labelOf } from '../../lib/shared';
import { DEMO_BUILD, DEMO_PARTICIPANTS } from '../../lib/demo';
import { phoneRoute, screenParam, type PhoneScreen, type PhoneTab } from '../../lib/phone';
import { makeApi } from './ui';
import { nativeBridge } from '../dictation';
import { NeedsMe } from './needs-me';
import { DecisionScreen } from './decision';
import { Chat } from './chat';
import { VoiceScreen } from './voice';
import { SearchScreen } from './search';
import { RoadmapTab } from './roadmap';
import { ActivityTab } from './activity';
import { NativeScreen, PagingScreen, TranslateScreen } from './native';

const TOKEN_KEY = 'collabHubToken';
const REPO = process.env.TRIALOG_REPO || null;

const TABS: { id: PhoneTab; icon: string; label: string }[] = [
  { id: 'needs', icon: '◉', label: 'Needs me' },
  { id: 'chat', icon: '✉', label: 'Chat' },
  { id: 'roadmap', icon: '▤', label: 'Roadmap' },
  { id: 'activity', icon: '◔', label: 'Activity' },
];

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
      <input aria-label="Token" type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Token" className="min-h-12 rounded-xl border border-line bg-panel px-3 text-[16px] text-fg" />
      <button type="button" disabled={value.trim().length < 16} onClick={() => onToken(value.trim())} className="min-h-12 cursor-pointer rounded-xl border-0 bg-accent text-[15px] font-semibold text-bg disabled:opacity-50">Sign in</button>
    </main>
  );
}

export default function PhonePage() {
  const [token, setToken] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [me, setMe] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [tab, setTab] = useState<PhoneTab>('needs');
  const [screen, setScreen] = useState<PhoneScreen | null>(null);
  const [msg, setMsg] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [to, setTo] = useState<string | null>(null);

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
    const p = new URLSearchParams();
    if (t !== 'needs') p.set('tab', t);
    const sp = screenParam(s);
    if (sp) p.set('screen', sp);
    if (m) p.set('msg', String(m));
    window.history.pushState(null, '', `/m${p.size ? `?${p}` : ''}`);
    setTab(t); setScreen(s); setMsg(m);
  }, [tab, screen, msg]);
  // Closing a screen replaces the address at once. history.back() would land later (popstate) and undo a tab tapped in between.
  const close = useCallback(() => {
    const p = new URLSearchParams(window.location.search);
    p.delete('screen');
    window.history.replaceState(null, '', `/m${p.size ? `?${p}` : ''}`);
    setScreen(null);
  }, []);

  const unauthorized = useCallback(() => { localStorage.removeItem(TOKEN_KEY); setRefused(true); setToken(''); setMe(null); }, []);
  const api = useMemo(() => makeApi(token ?? '', unauthorized), [token, unauthorized]);

  useEffect(() => {
    if (!token) return;
    api('/api/participants').then((r) => r.json()).then((j: { me: string; participants: Participant[] }) => { setMe(j.me); setParticipants(j.participants); }, () => {});
  }, [api, token]);

  if (token === null) return null;
  if (!token) return <SignIn refused={refused} onToken={(t) => { localStorage.setItem(TOKEN_KEY, t); setRefused(false); setToken(t); }} />;
  if (!me) return <main className="grid min-h-dvh place-items-center text-muted">Connecting…</main>;

  const openMessage = (id: number) => go({ tab: 'chat', screen: null, msg: id });
  const openDecision = (id: string) => go({ screen: { kind: 'decision', id } });
  const toLabel = to ? labelOf(to, participants) : 'everyone';
  const hints = participants.flatMap((p) => [p.name, labelOf(p.name, participants)]);

  return (
    <div className="flex h-dvh flex-col bg-bg text-fg" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
      <main className={`min-h-0 flex-1 ${tab === 'chat' ? '' : 'overflow-y-auto px-3 pb-4'}`}>
        {tab === 'needs' ? (
          <>
            <NeedsMe api={api} me={me} participants={participants} onOpenDecision={openDecision} onOpenMessage={openMessage} onOpenTab={(t) => go({ tab: t, screen: null })} />
            <h2 className="m-0 mt-4 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">On the iPhone, outside the app</h2>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {([['native', 'live-activity', 'Live Activity'], ['native', 'island', 'Dynamic Island'], ['native', 'widget', 'Widget · Action button'], ['native', 'siri', 'Siri'], ['paging', '', 'Paging'], ['translate', '', 'Translation']] as const).map(([kind, which, text]) => (
                <button key={text} type="button" onClick={() => go({ screen: kind === 'native' ? { kind, which } : { kind } })}
                  className="min-h-9 cursor-pointer rounded-full border border-line bg-panel px-3 text-[12px] text-fg">{text}</button>
              ))}
            </div>
            {nativeBridge() ? (
              <button type="button" onClick={() => nativeBridge()?.postMessage({ type: 'switchHub' })}
                className="mt-4 min-h-11 w-full cursor-pointer rounded-xl border border-line bg-transparent text-[13px] text-muted">⇄ Switch hub…</button>
            ) : null}
          </>
        ) : null}
        {tab === 'chat' ? <Chat api={api} token={token} me={me} participants={participants} focus={msg} onUnauthorized={unauthorized}
          onVoice={() => go({ screen: { kind: 'voice' } })} onSearch={() => go({ screen: { kind: 'search' } })} draft={draft} setDraft={setDraft} to={to} setTo={setTo} /> : null}
        {tab === 'roadmap' ? <RoadmapTab api={api} repo={REPO} onVoice={() => go({ tab: 'chat', screen: { kind: 'voice' } })} /> : null}
        {tab === 'activity' ? <ActivityTab api={api} repo={REPO} onPaging={() => go({ screen: { kind: 'paging' } })} /> : null}
      </main>

      <nav aria-label="Tabs" className="grid grid-cols-4 border-t border-line bg-panel pt-1.5 text-center text-[10.5px]" style={{ paddingBottom: 'max(10px, env(safe-area-inset-bottom))' }}>
        {TABS.map((t) => (
          <button key={t.id} type="button" aria-current={tab === t.id ? 'page' : undefined} onClick={() => go({ tab: t.id, screen: null, msg: null })}
            className={`min-h-11 cursor-pointer border-0 bg-transparent ${tab === t.id ? 'font-semibold text-accent' : 'text-muted'}`}>
            <i aria-hidden="true" className="block text-[18px] not-italic leading-tight">{t.icon}</i>{t.label}
          </button>
        ))}
      </nav>

      {screen?.kind === 'decision' ? <DecisionScreen api={api} me={me} id={screen.id} onClose={close} onOpenMessage={openMessage} onOpenDecision={openDecision} /> : null}
      {screen?.kind === 'voice' ? <VoiceScreen api={api} to={to} toLabel={toLabel} hints={hints} start={draft} onClose={close}
        onSent={(m: Message) => { setDraft(''); go({ tab: 'chat', screen: null, msg: m.id }); }} /> : null}
      {screen?.kind === 'search' ? <SearchScreen api={api} participants={participants} onClose={close} onOpenMessage={openMessage} /> : null}
      {screen?.kind === 'paging' ? <PagingScreen api={api} onClose={close} /> : null}
      {screen?.kind === 'native' ? <NativeScreen api={api} which={screen.which} onClose={close} /> : null}
      {screen?.kind === 'translate' ? <TranslateScreen onClose={close} /> : null}
    </div>
  );
}

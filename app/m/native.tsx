'use client';

// Screens whose real thing lives outside the web page: paging (the hub's push levels, lib/paging.ts),
// and the native-only pieces of the iPhone app, shown as clearly labelled placeholders built from the
// hub's live data, each with what it would take to build. Translation is an exploration card.
import type { ReactNode } from 'react';
import type { ForYouItem } from '../../lib/for-you';
import type { HealthReport } from '../../lib/health';
import type { PrsTodayReport } from '../../lib/prs-today';
import { PAGES_PER_HOUR, apnsForLevel, levelFor, type PageLevel } from '../../lib/paging';
import type { NativeStub } from '../../lib/phone';
import { NativeBadge, Sheet, usePoll, type ApiFn } from './ui';

const LEVEL_TEXT: Record<PageLevel, { name: string; colour: string; what: string }> = {
  urgent: { name: 'Urgent', colour: 'var(--color-bad)', what: 'Breaks through Focus, chime «alarm». Something is down.' },
  'needs-you': { name: 'Needs you', colour: 'var(--color-decision)', what: 'Time-sensitive, chime «knock». A decision or a wait is blocked on you.' },
  normal: { name: 'Message', colour: 'var(--color-accent)', what: 'An ordinary push with the default chime: a message addressed to you.' },
  fyi: { name: 'FYI', colour: 'var(--color-muted)', what: 'Quiet, collected in «Needs me».' },
};

function levelOfItem(i: ForYouItem): PageLevel {
  if (i.kind === 'flight') return levelFor({ kind: 'flight', text: i.text });
  if (i.kind === 'silent') return 'fyi';
  return 'needs-you';
}

function Lock({ children, clock }: { children: ReactNode; clock?: string }) {
  const now = new Date();
  return (
    <div className="grid gap-2 rounded-[28px] p-3 text-[#f2f5ff]" style={{ background: 'linear-gradient(180deg,#23345e,#0f1628)' }}>
      <div className="text-center text-[48px] font-semibold leading-none">{clock ?? now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
      <div className="text-center text-[12.5px] opacity-85">{now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}</div>
      {children}
    </div>
  );
}

function Note({ head, title, body, tone }: { head: string; title: string; body?: string; tone?: 'crit' }) {
  return (
    <div className="grid gap-0.5 rounded-2xl px-3 py-2 text-[12.5px]" style={{ background: tone === 'crit' ? 'rgba(255,92,72,.32)' : 'rgba(255,255,255,.16)' }}>
      <span className="flex justify-between text-[10.5px] font-bold tracking-wider opacity-90"><span>{head}</span><span>now</span></span>
      <b>{title}</b>{body ? <span>{body}</span> : null}
    </div>
  );
}

function Takes({ items }: { items: string[] }) {
  return (
    <div className="grid gap-1 rounded-2xl border border-dashed border-decision px-3 py-2.5 text-[12.5px]">
      <b className="text-[12px] uppercase tracking-wider text-decision">What it would take</b>
      <ul className="m-0 grid gap-1 pl-4">{items.map((t) => <li key={t}>{t}</li>)}</ul>
    </div>
  );
}

export function PagingScreen({ api, onClose }: { api: ApiFn; onClose: () => void }) {
  const forYou = usePoll<{ items: ForYouItem[] }>(api, '/api/for-you', 30_000);
  const items = forYou.data?.items ?? [];
  return (
    <Sheet title="Paging" onClose={onClose}>
      <p className="m-0 text-[13px] text-muted">The hub, not the agent, sets how loud a push is. At most {PAGES_PER_HOUR} loud pages per agent an hour; quiet hours mute «needs you», never «urgent».</p>
      <Lock>
        {items.slice(0, 3).map((i) => {
          const level = levelOfItem(i);
          return <Note key={i.key} tone={level === 'urgent' ? 'crit' : undefined} head={`TRIALOG · ${LEVEL_TEXT[level].name.toUpperCase()}`} title={i.text} />;
        })}
        {!items.length ? <Note head="TRIALOG" title="Nothing would page you right now." /> : null}
      </Lock>
      <div className="grid gap-2 rounded-2xl border border-line bg-panel px-3 py-2.5 text-[12.5px]">
        {(Object.keys(LEVEL_TEXT) as PageLevel[]).map((l) => (
          <div key={l} className="grid grid-cols-[84px_1fr] gap-2">
            <b style={{ color: LEVEL_TEXT[l].colour }}>{LEVEL_TEXT[l].name}</b>
            <span>{LEVEL_TEXT[l].what} <span className="font-mono text-[10.5px] text-muted">{apnsForLevel(l).interruptionLevel}{apnsForLevel(l).sound ? ` · ${apnsForLevel(l).sound}` : ''}</span></span>
          </div>
        ))}
      </div>
      <Takes items={[
        'Built: the hub picks the level per push and limits it (lib/paging.ts, in the push sender).',
        'Native: «alarm.caf» and «knock.caf» in the app bundle; until then iOS plays the default chime.',
        'Native: the Time Sensitive Notifications capability on the App ID, or iOS treats them as active.',
        'Later: quiet hours set per person on the hub page, not only TRIALOG_QUIET_HOURS on the server.',
      ]} />
    </Sheet>
  );
}

const TITLES: Record<NativeStub, string> = { 'live-activity': 'Live Activity', island: 'Dynamic Island', widget: 'Widget and Action button', siri: 'Siri and Shortcuts' };

export function NativeScreen({ api, which, onClose }: { api: ApiFn; which: NativeStub; onClose: () => void }) {
  const forYou = usePoll<{ items: ForYouItem[] }>(api, '/api/for-you', 30_000);
  const health = usePoll<HealthReport>(api, '/api/health', 30_000);
  const prs = usePoll<PrsTodayReport>(api, '/api/prs-today', 60_000);
  const first = forYou.data?.items.find((i) => i.decision) ?? forYou.data?.items[0];
  const busy = health.data?.agents.find((a) => a.word === 'building' || a.word === 'reviewing') ?? health.data?.agents[0];
  const n = forYou.data?.items.length ?? 0;
  return (
    <Sheet title={TITLES[which]} onClose={onClose} aside={<NativeBadge />}>
      <p className="m-0 text-[12.5px] text-muted">A stand-in drawn by the web page from the hub's live data. The real one is native iOS and isn&rsquo;t built yet.</p>
      {which === 'live-activity' ? (
        <>
          <Lock>
            <div className="grid gap-1.5 rounded-[18px] px-3 py-2.5 text-[12px]" style={{ background: 'rgba(255,255,255,.16)' }}>
              <span className="flex justify-between text-[10.5px] opacity-90"><span>TRIALOG · {busy ? `${busy.participant.toUpperCase()} · ${busy.word}` : 'no agent'}</span><span>{prs.data?.count ?? '–'}/{prs.data?.goal ?? '–'} PRs</span></span>
              <span>{busy?.text || 'Nothing in flight.'}</span>
              <span className="h-[5px] overflow-hidden rounded bg-white/20"><i className="block h-full bg-[#5fc394]" style={{ width: `${Math.min(100, ((prs.data?.count ?? 0) / (prs.data?.goal || 1)) * 100)}%` }} /></span>
            </div>
            {first ? (
              <>
                <Note head="TRIALOG · NEEDS YOU" title={first.text} body="long press for answers" />
                <div className="grid gap-px overflow-hidden rounded-2xl text-[13px]">
                  {['Agree', 'Object with a reason… 🎙', 'Reply… 🎙'].map((t) => <span key={t} className="bg-white/20 px-3 py-2">{t}</span>)}
                  <span className="bg-white/20 px-3 py-2 text-[#ff9b8a]">Merge … now · Face ID</span>
                </div>
              </>
            ) : null}
          </Lock>
          <Takes items={[
            'A Widget Extension target with an ActivityKit Live Activity (SwiftUI) and a shared App Group.',
            'Push-to-start and update tokens: the hub stores them per device and sends «liveactivity» pushes (a migration for the token column).',
            'Notification actions: a UNNotificationCategory «decision» with Agree / Object (text input) / Reply, handled in the app delegate with the Keychain token.',
            'Face ID before a merge or deploy action: LAContext in the action handler.',
          ]} />
        </>
      ) : null}
      {which === 'island' ? (
        <>
          <div className="grid justify-items-center gap-2 rounded-2xl border border-line bg-panel p-3">
            <div className="flex min-w-[70%] items-center justify-between gap-3 rounded-[22px] bg-black px-3 py-1.5 text-[11.5px] text-[#f2f5ff]">
              <span>● {busy?.participant ?? '—'}</span><span className="truncate">{busy?.text || busy?.word || ''}</span>
            </div>
            <span className="text-[11px] uppercase tracking-wider text-muted">Press and hold</span>
            <div className="grid w-[92%] gap-1.5 rounded-[26px] bg-black px-3.5 py-2.5 text-[11.5px] text-[#f2f5ff]">
              <b>{busy ? `${busy.participant} · ${busy.word}` : 'No agent working'}</b>
              <span className="opacity-85">{busy?.text || 'Nothing in flight.'}</span>
              <span className="flex gap-1.5">{['Open', 'Message 🎙'].map((t) => <span key={t} className="rounded-lg bg-white/15 px-2.5 py-1 font-semibold">{t}</span>)}</span>
            </div>
          </div>
          <Takes items={[
            'The same Live Activity as the lock screen: compact, minimal and expanded regions in ActivityConfiguration.',
            'Buttons are App Intents (LiveActivityIntent) so they run without opening the app.',
            'The hub pushes an update when a flight changes (state, text) — one APNs call per change, rate-limited.',
          ]} />
        </>
      ) : null}
      {which === 'widget' ? (
        <>
          <div className="grid gap-1.5 rounded-[20px] bg-white/90 px-3 py-2.5 text-[12px] text-[#121a22]">
            <b>Trialog</b>
            <span className="flex items-baseline gap-2"><span className="text-[26px] font-extrabold leading-none">{n}</span><span>need you · {prs.data?.count ?? '–'}/{prs.data?.goal ?? '–'} PRs today</span></span>
            {first ? <span className="line-clamp-2">{first.text}</span> : null}
            <span className="grid grid-cols-2 gap-1.5"><span className="rounded-lg bg-[#2f5bd3] py-1 text-center font-semibold text-white">Agree</span><span className="rounded-lg bg-[#e8edf2] py-1 text-center font-semibold">Open</span></span>
          </div>
          <div className="grid justify-items-center gap-2 rounded-[22px] bg-black/60 p-3 text-center text-[12.5px] text-white">
            <span className="grid h-14 w-14 place-items-center rounded-full border-[3px] border-[#8aa8ff] text-[22px]">🎙</span>
            <b>Hold the Action button: talk to Trialog</b>
            <span>Built: the «Talk to Trialog» App Shortcut opens the voice screen (ios/Trialog/Intents.swift); pick it for the Action button in Settings.</span>
          </div>
          <Takes items={[
            'A WidgetKit extension (small and medium) reading /api/for-you with the token from a shared Keychain group.',
            'Agree on the widget: an interactive widget Button running an AppIntent that PUTs /api/decisions/<id>.',
            'Timeline refresh: every 15 min, plus a silent push from the hub when the list changes.',
          ]} />
        </>
      ) : null}
      {which === 'siri' ? (
        <>
          <div className="grid gap-2 rounded-[18px] border border-line bg-panel p-3 text-[13px]">
            <span className="h-11 w-11 justify-self-center rounded-full" style={{ background: 'conic-gradient(var(--color-accent),#e59266,#5fc394,var(--color-accent))' }} />
            <span className="text-[17px] font-bold">«What&rsquo;s blocking me in Trialog?»</span>
            <span>{n ? `${n} things: ${forYou.data?.items.slice(0, 2).map((i) => i.text).join('; ')}` : 'Nothing waits on you.'}</span>
          </div>
          <Takes items={[
            'Built: App Shortcuts «Open Needs me», «Talk to Trialog», «Show the roadmap» (ios/Trialog/Intents.swift). They open the app at that screen.',
            'Next: an «Agree to decision» AppIntent with a decision entity (AppEntity + query over /api/decisions), confirmation before it changes anything.',
            '«What\'s blocking me» answered by Siri without opening the app: an intent returning a dialog from /api/for-you.',
          ]} />
        </>
      ) : null}
    </Sheet>
  );
}

export function TranslateScreen({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="Translation" onClose={onClose} aside={<span className="font-mono text-[11px] text-decision">explore</span>}>
      <p className="m-0 text-[12.5px] text-muted">Exploration card: each reader reads in their own language; the original is kept, one tap away. Not built.</p>
      <div className="grid max-w-[88%] gap-0.5">
        <span className="text-[11px] text-muted">Barber · 11:01 <span className="font-mono text-[10.5px]">DE → EN</span></span>
        <div className="rounded-2xl border border-line bg-panel px-3 py-2 text-[14px]">Can I move my 14:00 customer to 15:30? The bus is late.</div>
        <details className="text-[12px] text-accent"><summary className="cursor-pointer">Show original</summary><div className="mt-1 rounded-2xl border border-line bg-panel px-3 py-2 text-[14px] text-fg">Kann ich meinen 14:00-Kunden auf 15:30 verschieben? Der Bus ist verspätet.</div></details>
      </div>
      <Takes items={[
        'A «language» per participant (roster setting or a migration), and a translated copy per language stored with the message (migration).',
        'Translate at send time with the same small model as Tidy; show the original one tap away.',
        'Decision: which messages get translated (all, or only between humans), and the cost per message.',
      ]} />
    </Sheet>
  );
}

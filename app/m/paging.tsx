'use client';

// The Paging screen of the phone app (/m?screen=paging): how loud the hub makes each push, the
// hourly budgets and quiet hours, all as the push sender uses them (GET /api/paging, lib/paging.ts),
// and how loud what waits on you now would ring.
import type { ForYouItem } from '../../lib/for-you';
import { levelForItem, type PageLevel, type PagingSettings } from '../../lib/paging';
import { Notice, Section, Sheet, usePoll, type ApiFn } from './ui';

const LEVEL_TEXT: Record<PageLevel, { name: string; colour: string; what: string }> = {
  urgent: { name: 'Urgent', colour: 'var(--color-bad)', what: 'Something is down. Comes through Focus and quiet hours, chime «alarm».' },
  'needs-you': { name: 'Needs you', colour: 'var(--color-decision)', what: 'A decision for you, a wait or a card is blocked on you. Comes through Focus, chime «knock».' },
  normal: { name: 'Message', colour: 'var(--color-accent)', what: 'A message addressed to you, the morning list. An ordinary push.' },
  fyi: { name: 'FYI', colour: 'var(--color-muted)', what: 'A page the hub turned down. Quiet, no chime.' },
};

function quietText(q: PagingSettings['quiet_hours']): string {
  if (!q.range) return 'Not set (TRIALOG_QUIET_HOURS on the server).';
  if (!q.readable) return `«${q.range}» can't be read, so there are none. Expected HH:MM–HH:MM.`;
  return `${q.range} (${q.time_zone}): «needs you» goes out quiet, «urgent» still rings. ${q.now ? 'On now.' : 'Not now.'}`;
}

/** The screen itself, from what the hub answered; kept apart from the polling so it renders in a test. */
export function PagingView({ settings, items }: { settings: PagingSettings; items: readonly Pick<ForYouItem, 'key' | 'kind' | 'text' | 'level' | 'decision'>[] }) {
  const paged = items.map((i) => ({ ...i, level: levelForItem(i, settings.quiet_hours.now) })).filter((i): i is typeof i & { level: PageLevel } => i.level !== null);
  return (
    <>
      <p className="m-0 text-[13px] text-muted">The hub, not the agent, sets how loud a push is.</p>
      <div className="grid gap-2 rounded-2xl border border-line bg-panel px-3 py-2.5 text-[12.5px]">
        {settings.levels.map((l) => (
          <div key={l.level} className="grid grid-cols-[84px_1fr] gap-2">
            <b style={{ color: LEVEL_TEXT[l.level].colour }}>{LEVEL_TEXT[l.level].name}</b>
            <span>{LEVEL_TEXT[l.level].what} <span className="font-mono text-[10.5px] text-muted">{l.interruption_level}{l.sound ? ` · ${l.sound}` : ''}</span></span>
          </div>
        ))}
      </div>
      <Section>Hourly limit</Section>
      <p className="m-0 text-[13px]">Per agent and person: {settings.urgent_per_hour} «urgent» an hour, then it counts as «needs you». {settings.needs_you_per_hour} «needs you» an hour, then it goes out quiet.</p>
      <Section>Quiet hours</Section>
      <p className="m-0 text-[13px]">{quietText(settings.quiet_hours)}</p>
      <Section>Waiting on you now</Section>
      <p className="m-0 text-[11.5px] text-muted">As each one pushed, before the hourly limit. A decision card to everyone sends no push, so it isn&rsquo;t listed.</p>
      {paged.length ? paged.map((i) => (
        <div key={i.key} className="grid grid-cols-[84px_1fr] gap-2 text-[12.5px]">
          <b style={{ color: LEVEL_TEXT[i.level].colour }}>{LEVEL_TEXT[i.level].name}</b><span>{i.text}</span>
        </div>
      )) : <p className="m-0 text-[13px] text-muted">Nothing that would page you.</p>}
      <p className="m-0 text-[11.5px] text-muted">«alarm» and «knock» are in the app from the build after 7; an older app plays the default chime instead.</p>
    </>
  );
}

export function PagingScreen({ api, onClose }: { api: ApiFn; onClose: () => void }) {
  const settings = usePoll<PagingSettings>(api, '/api/paging', 60_000);
  const forYou = usePoll<{ items: ForYouItem[] }>(api, '/api/for-you', 30_000);
  return (
    <Sheet title="Paging" onClose={onClose}>
      <Notice text={settings.error || forYou.error} />
      {settings.data ? <PagingView settings={settings.data} items={forYou.data?.items ?? []} /> : settings.error ? null : <p className="m-0 text-muted">Loading…</p>}
    </Sheet>
  );
}

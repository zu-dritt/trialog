// The «Where are we» board on screen (app/board.tsx): tiles, the lines with dots and who they wait
// on, the legend; opened from the «PRs today» chip on the page, and on top of the phone's Activity.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { BoardOpener, BoardView, messageOf } from '../app/board';
import type { BoardReport } from '../lib/board';
import type { Participant } from '../lib/shared';

const roster: Participant[] = [{ name: 'google', kind: 'agent', color: 2, label: 'Google' }];
const report = (over: Partial<BoardReport['tiles']> = {}, items: BoardReport['items'] = []): BoardReport => ({
  now: '2026-11-30T10:45:00.000Z',
  tiles: { merged_today: { count: 31, date: '2026-11-30', fetched_at: '2026-11-30T10:42:00.000Z' }, live: { version: 'v0.3', build: '258' }, now_cards: 4, runs_left: [], ...over },
  items, problem: null,
});
const items: BoardReport['items'] = [
  { kind: 'pr', key: 'pr-250', tag: 'PR 250', title: 'Release to test', href: 'https://github.com/zu-dritt/trialog/pull/250', dot: 'red', waits_on: 'Orchestrator', note: 'a decision card' },
  { kind: 'pr', key: 'pr-251', tag: 'PR 251', title: 'PRs of the day', href: 'https://github.com/zu-dritt/trialog/pull/251', dot: 'amber', waits_on: 'Google: review', note: '' },
  { kind: 'decision', key: 'decision-dc_1', tag: 'Decision', title: 'Turn on push?', href: '/?msg=2410', dot: 'red', waits_on: 'Orchestrator', note: '' },
  { kind: 'card', key: 'card-rm_aaaaaaaa', tag: 'Now', title: 'Where are we board', href: '/roadmap#rm_aaaaaaaa', dot: 'green', waits_on: 'Claude building', note: 'API done' },
];

test('three tiles, and «runs left» only when a seat reports it', () => {
  const html = renderToStaticMarkup(<BoardView report={report()} participants={roster} />);
  assert.match(html, /data-board-tile="merged".*>31<.*Merged today.*as of 11:42/);
  assert.match(html, /data-board-tile="live".*>258<.*Live build.*build · v0\.3/);
  assert.match(html, /data-board-tile="now".*>4<.*Roadmap Now: cards/);
  assert.doesNotMatch(html, /data-board-tile="runs"/);
  const runs = renderToStaticMarkup(<BoardView report={report({ runs_left: [{ participant: 'google', left: 12, at: '' }] })} participants={roster} />);
  assert.match(runs, /data-board-tile="runs".*>12<.*Google runs left/);
  const unknown = renderToStaticMarkup(<BoardView report={report({ merged_today: { count: null, date: '2026-11-30', fetched_at: null }, live: { version: '', build: '' } })} />);
  assert.match(unknown, /data-board-tile="merged".*>–</, 'unknown is a dash, not 0');
  assert.match(unknown, /data-board-tile="live".*>–</);
});

test('one line per item in the order given, with its dot, a link, and who it waits on; then the legend', () => {
  const html = renderToStaticMarkup(<BoardView report={report({}, items)} />);
  const order = [...html.matchAll(/data-board-item="([^"]+)" data-dot="([^"]+)"/g)].map((m) => `${m[1]}:${m[2]}`);
  assert.deepEqual(order, ['pr-250:red', 'pr-251:amber', 'decision-dc_1:red', 'card-rm_aaaaaaaa:green']);
  assert.match(html, /href="https:\/\/github.com\/zu-dritt\/trialog\/pull\/250"[^>]*target="_blank"/);
  assert.match(html, /href="\/roadmap#rm_aaaaaaaa"/);
  assert.match(html, />Orchestrator</);
  assert.match(html, />Google: review</);
  assert.match(html, /data-board-legend="".*moving.*waiting on an agent.*waiting on the orchestrator/);
  assert.match(renderToStaticMarkup(<BoardView report={report()} />), /Nothing in flight/);
  assert.match(html, /href="\/\?msg=2410"/, 'without a handler, a decision is a link');
  // With handlers: a decision opens in place, a card in the Roadmap tab; a PR stays a link to GitHub.
  const inPlace = renderToStaticMarkup(<BoardView report={report({}, items)} onOpenMessage={() => {}} onOpenRoadmap={() => {}} />);
  assert.match(inPlace, /<button type="button" data-board-item="decision-dc_1"/);
  assert.match(inPlace, /<button type="button" data-board-item="card-rm_aaaaaaaa"/);
  assert.match(inPlace, /<a data-board-item="pr-250"[^>]*href="https:/);
  assert.equal(messageOf(items[2]), 2410);
  assert.equal(messageOf(items[0]), null);
});

test('the page opens it from the «PRs today» chip; the phone shows it on top of Activity', () => {
  const opener = renderToStaticMarkup(<BoardOpener api={async () => new Response('{}')} participants={[]}><span data-prs-today="31" /></BoardOpener>);
  assert.match(opener, /<span class="contents"><button[^>]*data-board-opener=""[^>]*aria-expanded="false"[^>]*><span data-prs-today="31"><\/span><\/button><\/span>/);
  assert.equal(renderToStaticMarkup(<BoardOpener api={null} participants={[]}><span data-prs-today="31" /></BoardOpener>), '<span data-prs-today="31"></span>', 'no token: just the chip');
  const src = (f: string) => readFileSync(new URL(`../app/${f}`, import.meta.url), 'utf8');
  assert.match(src('prs-today.tsx'), /<BoardOpener api=\{api\} participants=\{participants\} onGoToMessage=\{onGoToMessage\}>\s*<PrsTodayChip /);
  assert.match(src('pane.tsx'), /<PrsTodayChips api=\{api\} participants=\{participants\} onGoToMessage=\{\(id\) => \{ if \(onGoToMessage\) onGoToMessage\(id\); else void goToMessage\(id\); \}\} \/>/, 'a decision jumps in place, no reload');
  assert.match(src('prs-today.tsx'), /<BoardOpener api=\{api\} participants=\{participants\} onGoToMessage=\{onGoToMessage\}>/);
  const board = src('board.tsx');
  assert.match(board, /const jump = onGoToMessage \? \(id: number\) => \{ setOpen\(false\); onGoToMessage\(id\); \}/, 'and closes the panel');
  assert.match(board, /addEventListener\('pointerdown', onPointer\)/, 'a press outside closes it');
  assert.match(src('m/page.tsx'), /<ActivityTab [^\n]*onOpenTab=\{\(t\) => go\(\{ tab: t, screen: null \}\)\} \/>/);
  const activity = src('m/activity.tsx');
  assert.match(activity, /usePoll<BoardReport>\(api, '\/api\/board', 60_000\)/);
  assert.ok(activity.indexOf('<BoardView') < activity.indexOf('PRs merged today'), 'the board comes first');
  assert.match(activity, /<BoardView [^\n]*onOpenMessage=\{onOpenMessage\} onOpenRoadmap=\{onOpenTab \? \(\) => onOpenTab\('roadmap'\) : undefined\}/, 'a decision in the chat, a card in the Roadmap tab');
});

test('a late PR line says how long, in red; an on-time one in muted grey', async () => {
  const { BoardLine } = await import('../app/board');
  const line = (over: Record<string, unknown>) => renderToStaticMarkup(<BoardLine item={{ kind: 'pr', key: 'pr-270', tag: 'PR 270', title: 'Re-wake', href: 'https://github.com/x/y/pull/270', dot: 'amber', waits_on: 'Google: merge', note: 'approved and green for 14 min, not merged', waited_min: 14, late: true, ...over } as never} />);
  assert.match(line({}), /<span data-late="" class="[^"]*text-bad[^"]*">approved and green for 14 min, not merged<\/span>/);
  assert.match(line({ late: false, waited_min: 5, note: 'approved and green for 5 min, not merged' }), /<span class="[^"]*text-muted[^"]*">approved and green for 5 min, not merged<\/span>/);
  assert.doesNotMatch(line({ waited_min: null, note: 'a decision card' }), /a decision card<\/span>/, 'no clock, no second line');
});


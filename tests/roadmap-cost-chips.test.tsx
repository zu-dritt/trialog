// «Kosten pro Karte» on the board (#2740): the brain chip, the cost chip and its popover, the
// Brain/Cost box in the card window, and the quiet board when a card has neither.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { RoadmapBoard, ViewCard, viewHeading } from '../app/roadmap-board';
import { CardChips, CostBox, CostLines, brainColor, costSummary, costText, estimateVsActual, nextPop } from '../app/card-cost';
import type { RoadmapCost, RoadmapItem } from '../lib/roadmap';

const card = (id: string, column: RoadmapItem['column'], position: number, over: Partial<RoadmapItem> = {}): RoadmapItem =>
  ({ id, column, position, title: `T ${id}`, note: '', owner: null, updated_by: 'claude', updated_at: '2026-12-01T08:00:00.000Z', progress: null, status: '', progress_at: null, description: '', attachments: [], reviewer: null, raised_by: null, moved_by: null, moved_at: null, entered_next_at: null, brain: '', costs: [], ...over });
const cost = (participant: string, kind: RoadmapCost['kind'], unit: RoadmapCost['unit'], amount: number, updated_at = '2026-12-01T10:00:00.000Z'): RoadmapCost => ({ participant, kind, unit, amount, updated_at });
const people = [
  { name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' },
  { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' },
  { name: 'grok', kind: 'agent', label: 'Grok', color: 'orange' },
  { name: 'google', kind: 'agent', label: 'Google', color: 'green' },
] as never;
const T = Date.parse('2026-12-01T12:00:00.000Z');

test('amounts read in their own unit', () => {
  assert.equal(costText('pct_week', 3), '3 % week');
  assert.equal(costText('pct_week', 0.25), '0.25 % week');
  assert.equal(costText('runs', 1), '1 run');
  assert.equal(costText('runs', 3), '3 runs');
  assert.equal(costText('usd', 0.4), '$0.40');
  assert.equal(costText('min', 15), '15 min');
});

test('the chip sums each unit on its own, never converted; estimates until anyone reports an actual', () => {
  assert.equal(costSummary([]), null);
  assert.equal(costSummary(undefined), null, 'a card from before migration 024');
  const est = costSummary([cost('claude', 'estimate', 'pct_week', 3), cost('grok', 'estimate', 'usd', 0.3)])!;
  assert.equal(est.actual, false);
  assert.equal(est.text, 'est. ≈ 3 % week · $0.30');
  const mixed = costSummary([
    cost('claude', 'estimate', 'pct_week', 1.5), cost('claude', 'actual', 'pct_week', 2.1), cost('claude', 'actual', 'min', 15),
    cost('google', 'actual', 'runs', 3), cost('grok', 'actual', 'usd', 0.4),
  ])!;
  assert.equal(mixed.actual, true);
  assert.equal(mixed.text, '2.1 % week · 3 runs · $0.40 · 15 min', 'actuals only, in the order % week, runs, $, min');
  assert.deepEqual(costSummary([cost('claude', 'actual', 'usd', 0.1), cost('grok', 'actual', 'usd', 0.2)])!.sums, [{ unit: 'usd', amount: 0.3 }], 'no float dust');
});

test('estimate → actual, only for a unit that has both', () => {
  assert.deepEqual(estimateVsActual([cost('claude', 'estimate', 'pct_week', 1.5), cost('claude', 'actual', 'pct_week', 2.1), cost('grok', 'actual', 'usd', 0.4)]),
    ['% of the week: est. 1.5 % week → 2.1 % week']);
  assert.deepEqual(estimateVsActual([cost('claude', 'estimate', 'runs', 2)]), []);
});

test('a brain gets the colour of its family', () => {
  assert.equal(brainColor('Opus 5.5 · High'), '#e3a33b');
  assert.equal(brainColor('Sonnet 5.5 · Medium'), '#b58cf5');
  assert.equal(brainColor('haiku'), '#3fd0a5');
  assert.equal(brainColor('agy · Gemini'), '#5aa9ff');
  assert.equal(brainColor('Grok 4 · High'), '#8b91a0');
});

test('the popover: hover shows it, leaving hides it, a tap pins it until a second tap, a tap elsewhere or Esc', () => {
  assert.equal(nextPop(null, 'enter'), 'hover');
  assert.equal(nextPop('hover', 'leave'), null);
  assert.equal(nextPop('hover', 'tap'), 'pinned', 'tap while hovering pins it');
  assert.equal(nextPop(null, 'tap'), 'pinned', 'a tap on a phone, with no hover');
  assert.equal(nextPop('pinned', 'leave'), 'pinned', 'pinned stays when the mouse leaves');
  assert.equal(nextPop('pinned', 'enter'), 'pinned');
  assert.equal(nextPop('pinned', 'tap'), null);
  assert.equal(nextPop('pinned', 'away'), null);
});

test('on the board: 🧠 and the cost chip on a card that has them, nothing on one that has neither', () => {
  const items = [
    card('rm_aaaaaaaa', 'now', 0, { title: 'Kosten pro Karte', owner: 'claude', brain: 'Opus 5.5 · High', costs: [cost('claude', 'estimate', 'pct_week', 3), cost('grok', 'estimate', 'usd', 0.3)] }),
    card('rm_bbbbbbbb', 'next', 0, { title: 'Tidy up' }),
    card('rm_cccccccc', 'done', 0, { title: 'Bridge', costs: [cost('google', 'actual', 'runs', 3)] }),
  ];
  const html = renderToStaticMarkup(<RoadmapBoard items={items} participants={people} now={new Date(T)} />);
  assert.match(html, /data-card-chips="rm_aaaaaaaa"/);
  assert.match(html, /data-brain-chip=""[^>]*>🧠 Opus 5\.5 · High</);
  assert.match(html, /data-cost-chip="rm_aaaaaaaa" data-cost-kind="estimate"[^>]*>est\. ≈ 3 % week · \$0\.30</);
  assert.match(html, /aria-expanded="false"/, 'the popover starts closed');
  assert.match(html, /data-cost-chip="rm_cccccccc" data-cost-kind="actual"[^>]*>3 runs</, 'a cost without a brain');
  assert.ok(!/data-card-chips="rm_bbbbbbbb"/.test(html), 'neither: no chips, the board stays quiet');
  assert.equal(renderToStaticMarkup(<CardChips card={card('rm_x', 'next', 0, { brain: undefined as never, costs: undefined as never })} participants={people} now={T} />), '', 'a card from before migration 024');
});

test('the popover lists who spent what, estimates first, then the sum and estimate → actual', () => {
  const c = card('rm_d', 'done', 0, { costs: [cost('grok', 'actual', 'usd', 0.4), cost('claude', 'actual', 'pct_week', 2.1), cost('claude', 'estimate', 'pct_week', 1.5, '2026-12-01T10:00:00.000Z')] });
  const html = renderToStaticMarkup(<CostLines card={c} participants={people} now={T} />);
  assert.deepEqual([...html.matchAll(/data-cost-line="([^"]+)"/g)].map((m) => m[1]), ['claude/estimate/pct_week', 'grok/actual/usd', 'claude/actual/pct_week']);
  assert.match(html, />Claude<\/span><span class="text-muted">expects · 2 h ago</);
  assert.match(html, />Grok<\/span><span class="text-muted">spent · 2 h ago</);
  assert.match(html, /<span>Spent<\/span><span[^>]*>2\.1 % week · \$0\.40</);
  assert.match(html, /% of the week: est\. 1\.5 % week → 2\.1 % week/);
});

test('the card window has the Brain/Cost box, and says what is missing when nothing is set', () => {
  const full = card('rm_now1', 'now', 0, { title: 'Kosten pro Karte', owner: 'claude', brain: 'Opus 5.5 · High', costs: [cost('claude', 'estimate', 'pct_week', 3)] });
  const html = renderToStaticMarkup(<ViewCard card={full} participants={people} now={T} status={null} onClose={() => {}} repo="zu-dritt/trialog" />);
  assert.match(html, /data-cost-box=""/);
  assert.match(html, /🧠 Opus 5\.5 · High/);
  assert.match(html, /data-cost-row="claude\/estimate\/pct_week"/);
  assert.match(html, /<span class="text-xs text-muted">Expected<\/span><span data-cost-kind="estimate"[^>]*>est\. ≈ 3 % week</);
  const empty = renderToStaticMarkup(<CostBox card={card('rm_e', 'next', 0)} participants={people} now={T} />);
  assert.match(empty, /No brain set yet\. It is set when the card is planned\./);
  assert.match(empty, /No cost yet\. Before the work, the owner adds an estimate/);
});

test('every title opens its card: Done and read-only cards in the view window, Next and Later in the edit window with the box', () => {
  assert.equal(viewHeading('now'), 'Card in Now · read-only while someone works on it');
  assert.equal(viewHeading('done'), 'Card in Done');
  assert.equal(viewHeading('later'), 'Card in Later');
  const items = [card('rm_n', 'now', 0), card('rm_x', 'next', 0), card('rm_d', 'done', 0)];
  const editing = renderToStaticMarkup(<RoadmapBoard items={items} actions={{ place: () => {}, edit: async () => true, remove: async () => true }} />);
  assert.match(editing, /data-view="rm_n"/);
  assert.match(editing, /data-edit="rm_x"/);
  assert.match(editing, /data-view="rm_d"/, 'Done opens too, read-only');
  const reading = renderToStaticMarkup(<RoadmapBoard items={items} />);
  assert.deepEqual([...reading.matchAll(/data-view="([^"]+)"/g)].map((m) => m[1]), ['rm_d', 'rm_n', 'rm_x'], 'without rights, every card opens read-only');
});

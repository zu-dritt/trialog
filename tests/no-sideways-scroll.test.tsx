// The hub page must not scroll sideways (playground, 30 Nov): measured in the browser at 375, 800,
// 1024 and 1280 px, the page was 417, 1051 and 1042 px wide before. Three causes, each pinned here
// (a test renderer has no layout, so the widths themselves are measured by hand; see the PR).
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { HealthChip } from '../app/health';
import { FlightStrip } from '../app/flight';

const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'grok', kind: 'agent', label: 'Grok', color: 'orange' }] as never;
const T = Date.parse('2026-11-30T12:00:00.000Z');

test('the strip\'s screen-reader text is clipped by the strip: its scroller is positioned', () => {
  const html = renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={[{ participant: 'grok', state: 'working', text: 'a long flight text that runs past the edge', since: new Date(T).toISOString(), updated_at: new Date(T).toISOString(), last_message_at: null }]} />);
  // An sr-only span is absolute; without a positioned scroller its box hung past the page's right edge.
  assert.match(html, /<div role="status" aria-label="Work in flight" class="relative [^"]*overflow-x-auto/);
  assert.match(html, /class="sr-only"/);
});

test('a health chip\'s card takes no room while shut, and can open leftwards', () => {
  const agent = { participant: 'grok', emoji: '🔥', heard_at: null, heard_ago_ms: 60_000, heartbeat: 'green', word: 'building', state: 'working', text: 'x', blocked: null, last_merge: null, missed_wake: null } as never;
  const html = renderToStaticMarkup(<HealthChip agent={agent} ageMs={60_000} participants={P} />);
  const tip = /<div id="[^"]*" role="tooltip"[^>]*class="([^"]*)"/.exec(html)?.[1] ?? '';
  assert.match(tip, /(^| )hidden( |$)/, 'display none while shut: an invisible card still widened the page');
  assert.doesNotMatch(tip, /(^| )invisible( |$)/);
  assert.match(tip, /group-hover:block/);
  assert.match(tip, /(^| )left-0( |$)/, 'rightwards by default; a chip near the right edge switches to right-0 when it opens');
  assert.match(readFileSync(new URL('../app/health.tsx', import.meta.url), 'utf8'), /leftwards \? 'right-0' : 'left-0'/);
});

test('on a phone the header has no Split button (it can only be greyed out there, and it pushed «⋯» off the edge)', () => {
  assert.match(readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8'), /<SplitToggle [^>]*className="max-sm:hidden" \/>/);
});

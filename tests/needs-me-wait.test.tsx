// «Needs me» says who is waiting on you, and since when (card rm_2831adc7e68287dd).
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { WaitHead, waitTitle } from '../app/m/needs-me';
import { sinceLabel } from '../app/waits';

const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' }] as never;

test('a wait on Needs me: the agent in its colour with a dot, and since when', () => {
  const now = Date.parse('2026-11-30T10:00:00.000Z');
  const since = '2026-11-30T09:31:00.000Z';
  const html = renderToStaticMarkup(<WaitHead by="claude" since={since} participants={P} now={now} />);
  assert.match(html, /data-wait-by="claude"[^>]*style="color:([^"]+)"><span aria-hidden="true"[^>]*style="background:\1"><\/span>Claude/);
  assert.ok(html.includes(`waits on you since ${sinceLabel(since, new Date(now))}, 29 min`));
  assert.doesNotMatch(html, /maybe stale/);
  const stale = renderToStaticMarkup(<WaitHead by="claude" since={since} participants={P} now={now} stale />);
  assert.match(stale, /data-stale=""/);
  assert.ok(stale.includes(`waited on you since ${sinceLabel(since, new Date(now))}, 29 min · maybe stale`));
  assert.match(sinceLabel(since, new Date(now)), /^\d{2}:\d{2}$/, 'today: just the time, 24 hours');
  assert.match(sinceLabel('2026-11-28T16:05:00.000Z', new Date(now)), /^28 Nov, \d{2}:\d{2}$|^Nov 28, \d{2}:\d{2}$/, 'another day: the day in front');
});

test('the wait\'s own words, without «Claude waits: » in front (the head says who)', () => {
  assert.equal(waitTitle({ kind: 'flight', by: 'claude', text: 'Claude waits: team-scoped Vercel token' }, P), 'team-scoped Vercel token');
  assert.equal(waitTitle({ kind: 'flight', text: 'Claude waits: no by, kept' }, P), 'Claude waits: no by, kept');
  assert.equal(waitTitle({ kind: 'card', by: 'claude', text: 'Card: Ship it' }, P), 'Card: Ship it');
});

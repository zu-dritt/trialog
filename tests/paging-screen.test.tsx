// The phone's Paging screen (app/m/paging.tsx) and the read-only GET /api/paging behind it: they show
// the push sender's own rules (lib/paging.ts), not a copy of them.
import { afterAll, afterEach, beforeAll, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { PagingView } from '../app/m/paging';
import { forYou } from '../lib/for-you';
import { PAGES_PER_HOUR, URGENT_PER_HOUR, levelFor, levelForItem, pagingSettings, resetPagingForTests, type PagingSettings } from '../lib/paging';

const TOKENS = { ana: 'ana-paging-token-0123456789abcd' };
type Handler = (request: Request) => Promise<Response>;
let getRoute: Handler;
const night = Date.parse('2026-11-29T23:30:00Z'); // 00:30 in Zurich
const noon = Date.parse('2026-11-29T11:00:00Z');

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.PARTICIPANTS = 'ana:human:Ana,scout:agent';
  process.env.ANA_TOKEN = TOKENS.ana;
  process.env.SCOUT_TOKEN = 'scout-paging-token-0123456789ab';
  ({ GET: getRoute } = (await import('../app/api/paging/route')) as unknown as { GET: Handler });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetPagingForTests(); delete process.env.TRIALOG_QUIET_HOURS; });
afterAll(() => { for (const name of ['PARTICIPANTS', 'ANA_TOKEN', 'SCOUT_TOKEN']) delete process.env[name]; });

test('GET /api/paging needs a token, and answers the push sender\'s levels, budgets and quiet hours', async () => {
  assert.equal((await getRoute(new Request('http://hub.test/api/paging'))).status, 401);
  process.env.TRIALOG_QUIET_HOURS = '22:00–7:00';
  vi.useFakeTimers({ now: night });
  const res = await getRoute(new Request('http://hub.test/api/paging', { headers: { Authorization: `Bearer ${TOKENS.ana}` } }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as PagingSettings;
  assert.deepEqual(body, {
    levels: [
      { level: 'urgent', interruption_level: 'time-sensitive', sound: 'alarm.caf' },
      { level: 'needs-you', interruption_level: 'time-sensitive', sound: 'knock.caf' },
      { level: 'normal', interruption_level: 'active', sound: 'default' },
      { level: 'fyi', interruption_level: 'passive', sound: null },
    ],
    urgent_per_hour: URGENT_PER_HOUR,
    needs_you_per_hour: PAGES_PER_HOUR,
    quiet_hours: { range: '22:00–7:00', readable: true, now: true, time_zone: 'Europe/Zurich' },
  });
});

test('paging settings: unset, unreadable and daytime quiet hours', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  assert.deepEqual(pagingSettings(night, undefined).quiet_hours, { range: null, readable: true, now: false, time_zone: 'Europe/Zurich' });
  assert.deepEqual(pagingSettings(night, '  ').quiet_hours, { range: null, readable: true, now: false, time_zone: 'Europe/Zurich' });
  assert.deepEqual(pagingSettings(night, '10pm-7am').quiet_hours, { range: '10pm-7am', readable: false, now: false, time_zone: 'Europe/Zurich' });
  assert.equal(pagingSettings(noon, '22:00–07:00').quiet_hours.now, false);
});

test('an item on «Needs me» is shown at the level its push had', () => {
  assert.equal(levelForItem({ kind: 'flight', text: 'Grok waits: the hub is down, go for a rollback?' }, false), 'urgent');
  assert.equal(levelForItem({ kind: 'flight', text: 'Grok waits: tests failing on PR 37' }, false), 'needs-you');
  assert.equal(levelForItem({ kind: 'card', text: 'Card: Ship (waiting on Ana)' }, false), 'needs-you');
  assert.equal(levelForItem({ kind: 'card', text: 'Card: Ship (waiting on Ana)' }, true), 'fyi', 'quiet hours');
  assert.equal(levelForItem({ kind: 'flight', text: 'Grok waits: the hub is down' }, true), 'urgent', 'urgent rings in quiet hours');
  assert.equal(levelForItem({ kind: 'decision', text: 'Agree or Object: ship v0.3?' }, false), null, 'a decision card to everyone sends no push');
  assert.equal(levelForItem({ kind: 'decision', text: 'Agree or Object: ship v0.3?', decision: { to_you: true } }, false), 'needs-you', 'a card addressed to you pages you');
  assert.equal(levelForItem({ kind: 'decision', text: 'Agree or Object: ship v0.3?', decision: { to_you: true } }, true), 'fyi', 'quiet hours');
  assert.equal(levelForItem({ kind: 'flight', text: 'Grok waits: go for a rollback?', level: 'urgent' }, false), 'urgent', 'the level judged on the whole flight wins over the shown step');
  assert.equal(levelForItem({ kind: 'silent', text: 'Grok silent 40 min' }, false), null);
});

test('the Paging screen shows the levels, both budgets, quiet hours and what would page you now', () => {
  const settings = pagingSettings(night, '22:00–07:00');
  const html = renderToStaticMarkup(<PagingView settings={settings} items={[
    { key: 'flight-grok', kind: 'flight', text: 'Grok waits: the hub is down' },
    { key: 'card-1', kind: 'card', text: 'Card: Ship (waiting on Ana)' },
    { key: 'decision-1', kind: 'decision', text: 'Agree or Object: ship v0.3?' },
    { key: 'decision-2', kind: 'decision', text: 'Agree or Object: tag build 230?', decision: { id: 'd2', to_you: true } },
  ]} />);
  for (const name of ['Urgent', 'Needs you', 'Message', 'FYI']) assert.match(html, new RegExp(`>${name}<`));
  assert.match(html, /time-sensitive · alarm\.caf/);
  assert.match(html, /passive</, 'fyi has no chime');
  assert.match(html, new RegExp(`${URGENT_PER_HOUR} «urgent» an hour, then it counts as «needs you». ${PAGES_PER_HOUR} «needs you» an hour`));
  assert.match(html, /22:00–07:00 \(Europe\/Zurich\).*On now\./);
  assert.match(html, /<b[^>]*>Urgent<\/b><span>Grok waits: the hub is down<\/span>/);
  assert.match(html, /<b[^>]*>FYI<\/b><span>Card: Ship \(waiting on Ana\)<\/span>/, 'a card at night goes out quiet');
  assert.doesNotMatch(html, /ship v0\.3/, 'a decision card to everyone sends no push, so it is not listed');
  assert.match(html, /<b[^>]*>FYI<\/b><span>Agree or Object: tag build 230\?<\/span>/, 'a decision for you is a «needs you» page, quiet at night');
  assert.match(html, /Waiting on you now<\/h2><p[^>]*>As each one pushed, before the hourly limit\./);
});

test('the Paging screen says when quiet hours are unset or unreadable, and when nothing would page you', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  assert.match(renderToStaticMarkup(<PagingView settings={pagingSettings(noon, undefined)} items={[]} />), /Not set \(TRIALOG_QUIET_HOURS on the server\)\..*Nothing that would page you\./);
  assert.match(renderToStaticMarkup(<PagingView settings={pagingSettings(noon, '10pm-7am')} items={[]} />), /«10pm-7am» can(&#x27;|')t be read/);
});

test('a wait with several steps is listed at the level its push had, judged on the whole flight text', () => {
  const text = 'Grok: the hub is down, check the logs; Ana: go for a rollback?';
  assert.equal(levelFor({ kind: 'flight', text }), 'urgent', 'the push sender judges the whole text');
  const items = forYou({
    me: 'ana',
    participants: [{ name: 'ana', kind: 'human', color: 0, label: 'Ana' }, { name: 'scout', kind: 'agent', color: 1, label: 'Scout' }],
    decisions: [], roadmap: [], merged: new Set(), repo: null, now: noon,
    flights: [{ participant: 'scout', state: 'waiting', text, since: '2026-11-29T10:00:00.000Z', updated_at: '2026-11-29T10:00:00.000Z', last_message_at: null }],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].text, 'Scout waits: go for a rollback?', 'only the step for Ana is shown');
  assert.equal(items[0].level, 'urgent');
  assert.equal(levelForItem(items[0], false), 'urgent');
  const html = renderToStaticMarkup(<PagingView settings={pagingSettings(noon, undefined)} items={items} />);
  assert.match(html, /<b[^>]*>Urgent<\/b><span>Scout waits: go for a rollback\?<\/span>/);
});

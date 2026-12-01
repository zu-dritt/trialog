// The work-in-flight strip: which state shows, how long, and what fits on a phone.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { maybeStale, sinceLabel, waitAge } from '../app/waits';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { FlightStrip, flightAge, flightLinkLabel, flightSentence, flightTone } from '../app/flight';
import type { Flight } from '../lib/shared';

const T = Date.parse('2026-11-27T08:00:00.000Z');
const ago = (min: number) => new Date(T - min * 60_000).toISOString();
const flight = (over: Partial<Flight>): Flight => ({ participant: 'claude', state: 'working', text: 'Journal 01', since: ago(5), updated_at: ago(1), last_message_at: ago(2), ...over });

test('working turns quiet only when both the flight and the last message are 20 minutes old', () => {
  assert.equal(flightTone(flight({}), T), 'working');
  assert.equal(flightTone(flight({ since: ago(30), last_message_at: ago(5) }), T), 'working', 'wrote recently');
  assert.equal(flightTone(flight({ since: ago(3), last_message_at: ago(90) }), T), 'working', 'just started');
  assert.equal(flightTone(flight({ since: ago(25), last_message_at: ago(21) }), T), 'quiet');
  assert.equal(flightTone(flight({ since: ago(25), last_message_at: null }), T), 'quiet', 'no message in a day');
  assert.equal(flightTone(flight({ state: 'waiting', since: ago(90), last_message_at: null }), T), 'waiting', 'waiting is never quiet');
  assert.equal(flightTone(flight({ state: 'idle', text: '' }), T), 'idle');
});

test('the age reads «now», «4 min», «1 h 05»', () => {
  assert.equal(flightAge(ago(0.5), T), 'now');
  assert.equal(flightAge(ago(4), T), '4 min');
  assert.equal(flightAge(ago(65), T), '1 h 05');
  assert.equal(flightAge(new Date(T + 60_000).toISOString(), T), 'now', 'a clock a little ahead is no negative age');
});

test('the strip: one entry per flight with its dot, name and words; the words hide on a phone', () => {
  const html = renderToStaticMarkup(<FlightStrip now={T} flights={[
    flight({}),
    flight({ participant: 'grok', state: 'waiting', text: 'review of PR 63', since: ago(4) }),
    flight({ participant: 'david', state: 'idle', text: '' }),
  ]} />);
  assert.match(html, /role="status" aria-label="Work in flight"/);
  assert.deepEqual([...html.matchAll(/data-flight="([a-z]+)"/g)].map((m) => m[1]), ['working', 'waiting', 'idle']);
  assert.match(html, /title="Claude: working on «Journal 01» · 5 min"/);
  assert.match(html, /waiting for «review of PR 63»/);
  assert.match(html, /max-sm:hidden/);
  assert.equal(renderToStaticMarkup(<FlightStrip now={T} flights={[]} />), '', 'nobody in flight: no strip');
});

test('a quiet flight says so', () => {
  assert.equal(flightSentence(flight({ since: ago(40), last_message_at: ago(30) }), T, 'Claude'), 'Claude: quiet, last on «Journal 01» · 40 min');
});

test('the page shows the strip once: under the header, or above the message box (never in split view)', () => {
  const page = readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /<FlightBar token=\{token\} onUnauthorized=\{refuseToken\} participants=\{participants\} position=/);
  assert.match(page, /const flightAtBottom = flightPosition === 'bottom' && !splitVisible;/);
  assert.match(page, /\{flightAtBottom && flightBar\}/);
  assert.match(page, /\{!flightAtBottom && flightBar\}/);
});

test('«⇅» moves the strip; the choice is kept in this browser; the minutes are never cut off', async () => {
  const { readFlightPosition, writeFlightPosition, FLIGHT_POSITION_KEY } = await import('../app/flight');
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  assert.equal(readFlightPosition(storage), 'top');
  writeFlightPosition(storage, 'bottom');
  assert.equal(store.get(FLIGHT_POSITION_KEY), 'bottom');
  assert.equal(readFlightPosition(storage), 'bottom');
  assert.equal(readFlightPosition({ getItem: () => 'sideways' }), 'top');
  assert.equal(readFlightPosition({ getItem: () => { throw new Error('private mode'); } }), 'top');
  const html = renderToStaticMarkup(<FlightStrip now={T} flights={[flight({})]} position="bottom" onFlip={() => {}} />);
  assert.match(html, /data-position="bottom"[^>]*border-t/);
  assert.match(html, /aria-label="Move the work-in-flight strip to the top"[^>]*>⇅</);
  assert.match(html, /<span class="flex-none text-muted max-sm:hidden">· 5 min<\/span>/, 'the age sits outside the part that shortens');
  assert.ok(!renderToStaticMarkup(<FlightStrip now={T} flights={[flight({})]} />).includes('data-flip'), 'no ⇅ without a way to flip');
});

test('screen readers hear each whole sentence, also on a phone where the words are hidden', () => {
  const html = renderToStaticMarkup(<FlightStrip now={T} flights={[flight({ participant: 'grok', state: 'waiting', text: 'CI', since: ago(4) })]} />);
  assert.match(html, /<span class="sr-only">Grok: waiting for «CI» · 4 min<\/span><span aria-hidden="true" class="contents">/);
});

test('only the entries are the live region; «⇅» sits outside it and shows a focus ring', () => {
  const html = renderToStaticMarkup(<FlightStrip now={T} flights={[flight({})]} onFlip={() => {}} />);
  const live = /<div role="status" aria-label="Work in flight"[^>]*>([^]*?)<\/div><button/.exec(html);
  assert.ok(live, 'the button comes after the live region, not inside it');
  assert.match(html, /<button[^>]*focus-visible:outline-2[^>]*>⇅<\/button>/);
});

test('a human entry: red and blinking while an agent waits on them, grey otherwise', async () => {
  const { waitingOn, humanSentence } = await import('../app/flight');
  const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' }, { name: 'grok', kind: 'agent', label: 'Grok', color: 'orange' }] as never;
  const human = { name: 'david', label: 'Orchestrator' };
  const flights = [
    flight({ participant: 'claude', state: 'waiting', text: 'David: merge PR 36' }),
    flight({ participant: 'grok', state: 'waiting', text: 'orchestrator:  go for the demo' }),
    flight({ participant: 'grok', state: 'waiting', text: 'review of PR 82' }),
    flight({ participant: 'claude', state: 'working', text: 'David: not a wait' }),
  ];
  assert.deepEqual(waitingOn(flights, human).map((w) => [w.by, w.text]), [['claude', 'merge PR 36'], ['grok', 'go for the demo']], 'by name or label, any case, only «waiting»');
  assert.deepEqual(waitingOn([flight({ participant: 'claude', state: 'waiting', text: 'review of PR 82' })], human), []);
  assert.equal(humanSentence('Orchestrator', [], P), 'Orchestrator: nothing waiting on you');
  const since = sinceLabel(flights[0].since, new Date(T));
  assert.match(since, /^\d{2}:\d{2}$/, 'a 24-hour time today');
  const age = waitAge(flights[0].since, T);
  assert.equal(humanSentence('Orchestrator', waitingOn(flights.slice(0, 2), human), P, new Date(T)), `Orchestrator: Claude waits on you since ${since}, ${age}: merge PR 36; Grok waits on you since ${since}, ${age}: go for the demo`);
  const html = renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={flights.slice(0, 1)} />);
  assert.match(html, /data-human="david" data-waiting=""/);
  assert.match(html, /blink-red/);
  // Who waits, in their colour, and since when (card rm_2831adc7e68287dd).
  assert.match(html, new RegExp(`<button type="button" data-wait-by="claude"[^>]*style="color:([^"]+)"><span aria-hidden="true"[^>]*style="background:\\1"></span>Claude</button> <span class="text-\\[#ff7b72\\]">waits on you since ${since}, ${age}: merge PR 36`), 'the name and its dot in the agent\'s colour, the time and the age');
  const calm = renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={[flight({})]} />);
  assert.match(calm, /data-human="david"/);
  assert.doesNotMatch(calm, /blink-red/);
  assert.match(calm, /nothing waiting on you/);
});

test('a wait over half an hour old whose agent has written since: grey, «maybe stale», no red blink', async () => {
  const { waitingOn, humanSentence } = await import('../app/flight');
  const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'grok', kind: 'agent', label: 'Grok', color: 'orange' }] as never;
  const at = (min: number) => new Date(T - min * 60_000).toISOString();
  // Set 70 min ago; Grok wrote 20 min ago: the token was done an hour since (30 Nov).
  const old = flight({ participant: 'grok', state: 'waiting', text: 'David: token', since: at(70), last_message_at: at(20) });
  const html = renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={[old]} />);
  assert.match(html, /data-stale=""[^>]*>waited on you since \d{2}:\d{2}, 1 h 10 min · maybe stale: token/);
  assert.doesNotMatch(html, /blink-red/, 'a wait that may be over does not blink red');
  assert.match(html, /data-human="david" data-waiting=""/, 'it still shows');
  assert.match(humanSentence('Orchestrator', waitingOn([old], { name: 'david', label: 'Orchestrator' }), P, new Date(T)), /Grok waits on you since \d{2}:\d{2}, 1 h 10 min \(maybe stale\): token/);
  // Only its own ask, posted as it set the wait: not stale. Under half an hour: not stale either.
  assert.match(renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={[{ ...old, last_message_at: at(68) }]} />), /blink-red/);
  assert.match(renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={[{ ...old, since: at(25), last_message_at: at(5) }]} />), /blink-red/);
});

test('a chip in the strip is a button whose hover or tap shows the whole flight: state, all its text, since when, whom it waits on', async () => {
  const { FlightDetail } = await import('../app/flight');
  const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' }] as never;
  const long = 'Coordinator: routing reviews for PR 257, PR 251 and PR 244 to Grok and Google, then the TestFlight build';
  const f = flight({ participant: 'claude', state: 'working', text: long, since: ago(70) });
  const html = renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={[f]} />);
  assert.match(html, /<span data-flight="working" title="Claude: working on «Coordinator: routing reviews[^"]*" role="button" tabindex="0" aria-label="Claude: working on «Coordinator: routing reviews[^"]*" aria-expanded="false"/, 'its full sentence is its title and its name for screen readers');
  // The panel itself (opened by hover or a tap in the browser).
  const detail = renderToStaticMarkup(<FlightDetail flight={f} tone="working" shown="Claude" now={T} participants={P} />);
  assert.match(detail, /role="dialog" aria-label="Claude&#x27;s flight"/);
  assert.match(detail, />working on</);
  assert.ok(detail.includes('then the TestFlight build'), 'all of the text, not cut');
  assert.ok(detail.includes(`since ${sinceLabel(f.since, new Date(T))}, 1 h 10 min`));
  assert.doesNotMatch(detail, /waits on/);
  const wait = flight({ participant: 'claude', state: 'waiting', text: 'David: team-scoped Vercel token', since: ago(5) });
  assert.match(renderToStaticMarkup(<FlightDetail flight={wait} tone="waiting" shown="Claude" now={T} participants={P} />), />waits on Orchestrator</);
});

test('the panel sits right at the chip, no gap, and opens upward from a strip at the bottom (Google, PR 258)', async () => {
  const { FlightDetail, detailAt } = await import('../app/flight');
  const view = { width: 1280, height: 800 };
  const r = { top: 40, bottom: 62, left: 300 };
  assert.deepEqual(detailAt(r, view, 'top'), { top: 62, left: 300 }, 'right under the chip: its own padding bridges the way');
  assert.deepEqual(detailAt({ top: 760, bottom: 782, left: 300 }, view, 'bottom'), { bottom: 40, left: 300 }, 'a strip at the bottom: above the chip');
  assert.deepEqual(detailAt({ top: 700, bottom: 722, left: 300 }, view, 'top'), { bottom: 100, left: 300 }, 'no room below: above');
  assert.equal(detailAt({ top: 40, bottom: 62, left: 1200 }, view, 'top').left, 912, 'kept on screen');
  assert.equal(detailAt({ top: 40, bottom: 62, left: -20 }, view, 'top').left, 8);
  const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' }] as never;
  const f = flight({ participant: 'claude', state: 'working', text: 'iPhone app', since: ago(5) });
  const below = renderToStaticMarkup(<FlightDetail flight={f} tone="working" shown="Claude" now={T} participants={P} at={{ top: 62, left: 300 }} />);
  assert.match(below, /data-flight-detail="" style="position:fixed;left:300px;top:62px" class="z-50 block cursor-auto pt-1\.5"/);
  const above = renderToStaticMarkup(<FlightDetail flight={f} tone="working" shown="Claude" now={T} participants={P} at={{ bottom: 40, left: 300 }} />);
  assert.match(above, /data-flight-detail="" data-up="" style="position:fixed;left:300px;bottom:40px" class="z-50 block cursor-auto pb-1\.5"/);
});

test('a merged wait says «merged» in its panel too, and waits on no one', async () => {
  const { FlightDetail } = await import('../app/flight');
  const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' }] as never;
  const done = flight({ participant: 'claude', state: 'waiting', text: 'David: merge PR 36', since: ago(5) });
  const html = renderToStaticMarkup(<FlightDetail flight={done} tone="idle" over shown="Claude" now={T} participants={P} merged={new Set([36])} />);
  assert.match(html, /<span class="text-muted">merged<\/span>/);
  assert.doesNotMatch(html, /waits on/);
  assert.match(readFileSync(new URL('../app/flight.tsx', import.meta.url), 'utf8'), /if \(!\(e\.target as Element\)\.closest\('a'\)\) toggle\(\)/, 'a link in the chip opens itself and does not pin the panel');
});

test('maybeStale and the age of a wait', () => {
  const at = (min: number) => new Date(T - min * 60_000).toISOString();
  assert.equal(maybeStale({ since: at(31), last_message_at: at(10) }, T), true);
  assert.equal(maybeStale({ since: at(29), last_message_at: at(1) }, T), false, 'under half an hour');
  assert.equal(maybeStale({ since: at(60), last_message_at: at(56) }, T), false, 'the ask itself, within five minutes');
  assert.equal(maybeStale({ since: at(60), last_message_at: null }, T), false, 'not written since');
  assert.equal(maybeStale({ since: at(60), last_message_at: at(90) }, T), false, 'last wrote before the wait');
  assert.equal(waitAge(at(0), T), 'just now');
  assert.equal(waitAge(at(35), T), '35 min');
  assert.equal(waitAge(at(70), T), '1 h 10 min');
});

test('a tap on who waits opens their message about it: the hub\'s pick on «What waits on you»', async () => {
  const { waitMessageId } = await import('../app/flight');
  const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' }] as never;
  const opened: string[] = [];
  const html = renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={[flight({ participant: 'claude', state: 'waiting', text: 'David: merge PR 36' })]} onOpenWait={(by) => opened.push(by)} />);
  assert.doesNotMatch(html, /data-wait-by="claude"[^>]*disabled=""/, 'with a handler the name is a button you can press');
  assert.match(renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={[flight({ participant: 'claude', state: 'waiting', text: 'David: merge PR 36' })]} />), /data-wait-by="claude"[^>]*disabled=""/, 'without one, nothing to press');
  assert.deepEqual(opened, []);
  assert.equal(waitMessageId([{ kind: 'decision', message: { id: 3, room: 'main' } }, { kind: 'flight', by: 'claude', message: { id: 41, room: 'workshop' } }], 'claude'), 41);
  assert.equal(waitMessageId([{ kind: 'flight', by: 'claude' }], 'claude'), null, 'no message about it: nothing to open');
  assert.equal(waitMessageId([{ kind: 'flight', by: 'grok', message: { id: 9, room: 'main' } }], 'claude'), null);
});

test('an address in a flight is a link: the waiting pill opens the right pull request, in any repo', () => {
  assert.equal(flightLinkLabel('https://github.com/example-org/other-app/pull/36', 'zu-dritt/trialog'), 'other-app PR 36');
  assert.equal(flightLinkLabel('https://github.com/zu-dritt/trialog/pull/83', 'zu-dritt/trialog'), 'PR 83');
  const url = 'https://github.com/example-org/other-app/pull/36';
  const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' }] as never;
  const html = renderToStaticMarkup(<FlightStrip now={T} participants={P} flights={[flight({ participant: 'claude', state: 'waiting', text: `David: merge ${url}.`, since: ago(2) })]} />);
  const human = html.slice(html.indexOf('data-human='), html.indexOf('data-flight='));
  assert.match(human, new RegExp(`<a href="${url}" target="_blank" rel="noopener noreferrer" title="${url}"[^>]*>other-app PR 36</a>\\.`), 'a real link, the full sentence stop outside it');
  assert.doesNotMatch(human.slice(human.indexOf('<a ')), /aria-hidden/, 'the link is not hidden from screen readers');
  const agent = html.slice(html.indexOf('data-flight='));
  assert.match(agent, /<a href="https:\/\/github\.com\/example-org\/other-app\/pull\/36" tabindex="-1"/, 'in the agent’s own (hidden) text: clickable, not a tab stop');
});

test('«waiting for David: …» and «waiting on the orchestrator: …» count as waits on him; the pill does not cut a link on a phone', async () => {
  const { waitingOn } = await import('../app/flight');
  const human = { name: 'david', label: 'Orchestrator' };
  const f = (text: string) => ({ participant: 'claude', state: 'waiting', text, since: '2026-11-27T11:00:00Z' }) as Flight;
  assert.deepEqual(waitingOn([f('waiting for David: merge PR 37')], human).map((w) => w.text), ['merge PR 37']);
  assert.deepEqual(waitingOn([f('Waiting on Orchestrator: go for the demo')], human).map((w) => w.text), ['go for the demo']);
  assert.deepEqual(waitingOn([f('waiting for review: PR 87')], human), [], 'someone else');
  const src = readFileSync(new URL('../app/flight.tsx', import.meta.url), 'utf8');
  assert.match(src, /min-w-0 font-semibold sm:max-w-\[72ch\] sm:truncate/, 'truncated only from sm up');
  assert.match(src, /max-sm:w-\[calc\(100vw-4\.5rem\)\] max-sm:whitespace-normal/, 'on a phone a wait takes the width and wraps');
});

test('a flight with several steps: only «David: …» waits on him (red); «Grok: …» shows in Grok’s colour (#743)', async () => {
  const { flightSteps, waitingOn, FlightStepsText } = await import('../app/flight');
  assert.deepEqual(flightSteps('David: Ship it on PR 95; Grok: review PR 96'), [{ name: 'David', text: 'Ship it on PR 95' }, { name: 'Grok', text: 'review PR 96' }]);
  assert.deepEqual(flightSteps('David: merge https://github.com/a/b/pull/1; then deploy'), [{ name: 'David', text: 'merge https://github.com/a/b/pull/1; then deploy' }], 'an address never starts a step, nor does text without a name');
  assert.deepEqual(flightSteps('review of PR 96'), [{ name: null, text: 'review of PR 96' }]);
  const human = { name: 'david', label: 'Orchestrator' };
  const f = (text: string) => ({ participant: 'claude', state: 'waiting', text, since: '2026-11-27T14:00:00Z' }) as Flight;
  assert.deepEqual(waitingOn([f('David: Ship it on PR 95; Grok: review PR 96')], human).map((w) => w.text), ['Ship it on PR 95'], 'only his step');
  assert.deepEqual(waitingOn([f('Grok: review PR 96')], human), [], 'nothing for him: no red');
  assert.deepEqual(waitingOn([f('Grok: review PR 96; Orchestrator: go for the demo')], human).map((w) => w.text), ['go for the demo'], 'his step anywhere in the flight');
  const P = [{ name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' }, { name: 'grok', kind: 'agent', label: 'Grok', color: 'orange' }] as never;
  const html = renderToStaticMarkup(<FlightStepsText text="David: Ship it on PR 95; Grok: review PR 96" participants={P} />);
  assert.match(html, /data-step-for="david"[^>]*>Orchestrator: <\/span>Ship it on PR 95; <span class="font-semibold" data-step-for="grok"[^>]*>Grok: <\/span>review PR 96/);
});

test('the strip scrolls sideways without a visible scroll bar (playground #695)', () => {
  const html = renderToStaticMarkup(<FlightStrip now={0} flights={[{ participant: 'claude', state: 'working', text: 'a long piece of work', since: new Date(0).toISOString(), updated_at: new Date(0).toISOString(), last_message_at: null }]} />);
  assert.match(html, /aria-label="Work in flight" class="[^"]*overflow-x-auto \[scrollbar-width:none\] \[&amp;::-webkit-scrollbar\]:hidden"/);
});

test('an agent without a flight is in the strip too: grey, «no flight yet» (a new teammate, #1617)', () => {
  const T = Date.parse('2026-11-28T18:00:00Z');
  const people = [
    { name: 'david', kind: 'human', label: 'Orchestrator', color: 'blue' },
    { name: 'claude', kind: 'agent', label: 'Claude', color: 'purple' },
    { name: 'google', kind: 'agent', label: 'Google', color: 'green' },
  ] as never;
  const html = renderToStaticMarkup(<FlightStrip now={T} participants={people} flights={[{ participant: 'claude', state: 'working', text: 'MCP', since: '2026-11-28T17:50:00Z', updated_at: '2026-11-28T17:50:00Z', last_message_at: null }]} />);
  assert.match(html, /data-flight="none" title="Google: no flight yet"/);
  assert.ok(!html.includes('Claude: no flight yet'), 'an agent with a flight shows it, not this');
  assert.ok(!/David: no flight|Orchestrator: no flight/.test(html), 'humans keep their own line');
});

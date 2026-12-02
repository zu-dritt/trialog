// The demo hub: public tokens, a banner, one-click sign-in, and never a database.
import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEMO_PARTICIPANTS, isDemo } from '../lib/demo';
import { DEMO_BANNER, DemoBanner, DemoSignIn } from '../app/demo';
import { MIN_TOKEN_LENGTH } from '../lib/participants';

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; delete (globalThis as { __collabHubStore?: unknown }).__collabHubStore; });

test('demo mode is only TRIALOG_DEMO=1', () => {
  assert.equal(isDemo({ TRIALOG_DEMO: '1' }), true);
  for (const v of [undefined, '', '0', 'true', 'yes']) assert.equal(isDemo({ TRIALOG_DEMO: v }), false, String(v));
});

test('the public tokens are usable, distinct, and the same as in docs/demo.md', () => {
  const docs = readFileSync(new URL('../docs/demo.md', import.meta.url), 'utf8');
  const tokens = DEMO_PARTICIPANTS.map((p) => p.token);
  assert.equal(new Set(tokens).size, tokens.length);
  for (const p of DEMO_PARTICIPANTS) {
    assert.ok(p.token.length >= MIN_TOKEN_LENGTH, p.name);
    assert.ok(p.token.startsWith('demo-'), 'a demo token says what it is');
    assert.ok(docs.includes(`${p.name.toUpperCase()}_TOKEN=${p.token}`), `${p.name} is documented`);
  }
});

test('the banner and the sign-in buttons', () => {
  assert.match(renderToStaticMarkup(<DemoBanner />), new RegExp(DEMO_BANNER.slice(0, 20)));
  const html = renderToStaticMarkup(<DemoSignIn onPick={() => {}} />);
  for (const p of DEMO_PARTICIPANTS) assert.match(html, new RegExp(`Sign in as ${p.label}`));
});

test('a demo hub refuses to start with a database', async () => {
  process.env.TRIALOG_DEMO = '1';
  process.env.DATABASE_URL = 'postgres://example.invalid/db';
  const { getStore } = await import('../lib/store');
  await assert.rejects(getStore(), /TRIALOG_DEMO is set together with DATABASE_URL/);
});

test('the build writes TRIALOG_DEMO into the page, so the banner and buttons can show', () => {
  // Found in review: without this, the page never knows it is the demo.
  const config = readFileSync(new URL('../next.config.ts', import.meta.url), 'utf8');
  assert.match(config, /TRIALOG_DEMO: process\.env\.TRIALOG_DEMO === '1' \? '1' : ''/);
});

test('the header links the demo hub only for an https address, and never on the demo hub itself', async () => {
  const { demoLink } = await import('../lib/demo');
  assert.equal(demoLink('https://demo.example', false), 'https://demo.example/');
  assert.equal(demoLink('  https://demo.example/x  ', false), 'https://demo.example/x');
  for (const v of [undefined, '', 'http://demo.example', 'javascript:alert(1)', 'not a url', 'https://user:pw@demo.example']) {
    assert.equal(demoLink(v, false), null, String(v));
  }
  assert.equal(demoLink('https://demo.example', true), null);
});

test('the «⋯» menu links the seat supervisor only for a bare http address on this machine', async () => {
  const { supervisorLink } = await import('../lib/demo');
  assert.equal(supervisorLink('http://127.0.0.1:4550', false), 'http://127.0.0.1:4550/');
  assert.equal(supervisorLink(' http://localhost:4550/ ', false), 'http://localhost:4550/');
  for (const v of [undefined, '', 'https://127.0.0.1:4550', 'http://127.0.0.1', 'http://example.com:4550', 'http://127.0.0.1:4550/?k=abc', 'http://127.0.0.1:4550/x', 'http://u:p@127.0.0.1:4550', 'javascript:alert(1)']) {
    assert.equal(supervisorLink(v, false), null, String(v));
  }
  assert.equal(supervisorLink('http://127.0.0.1:4550', true), null, 'never on the demo hub');
  const page = (await import('node:fs')).readFileSync('app/page.tsx', 'utf8');
  assert.match(page, /label: 'Google supervisor', href: SUPERVISOR_LINK, target: 'trialog-supervisor'/);
  // The build writes in only the checked address: a pasted page.url (with its key) never reaches the client bundle (Google, hub #2820).
  const config = (await import('node:fs')).readFileSync('next.config.ts', 'utf8');
  assert.match(config, /TRIALOG_SUPERVISOR_URL: supervisorLink\(process\.env\.TRIALOG_SUPERVISOR_URL, process\.env\.TRIALOG_DEMO === '1'\) \?\? ''/);
  assert.doesNotMatch(config, /TRIALOG_SUPERVISOR_URL: process\.env\.TRIALOG_SUPERVISOR_URL \?\?/);
});

// Haptics on the phone page (card rm_15ec51f758f911b4, slice 2): in the iPhone app through its bridge,
// in a browser that can vibrate a short buzz, else nothing. And which taps get one.
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { test } from 'vitest';
import { VIBRATION, haptic } from '../app/m/ui';

test('in the iPhone app: the bridge gets the kind, and the browser does not buzz as well', () => {
  const posted: unknown[] = [];
  const buzzed: unknown[] = [];
  const where = { bridge: { postMessage: (m: unknown) => { posted.push(m); } }, vibrate: (p: number | number[]) => { buzzed.push(p); return true; } };
  assert.equal(haptic('success', where), 'app');
  assert.equal(haptic(undefined, where), 'app');
  assert.deepEqual(posted, [{ type: 'haptic', style: 'success' }, { type: 'haptic', style: 'light' }]);
  assert.deepEqual(buzzed, []);
});

test('in a browser that can vibrate: a short buzz per kind; a refusal or an error is no buzz, and no error', () => {
  const buzzed: (number | number[])[] = [];
  const vibrate = (p: number | number[]) => { buzzed.push(p); return true; };
  assert.equal(haptic('light', { bridge: null, vibrate }), 'vibrate');
  assert.equal(haptic('success', { bridge: null, vibrate }), 'vibrate');
  assert.equal(haptic('warning', { bridge: null, vibrate }), 'vibrate');
  assert.deepEqual(buzzed, [VIBRATION.light, VIBRATION.success, VIBRATION.warning]);
  assert.equal(haptic('light', { bridge: null, vibrate: () => false }), 'none', 'the browser said no (no tap on the page yet)');
  assert.equal(haptic('light', { bridge: null, vibrate: () => { throw new Error('blocked'); } }), 'none');
  assert.equal(haptic('light', { bridge: null, vibrate: null }), 'none', 'Safari: no vibrate');
  assert.equal(haptic('light', {}), 'none');
});

test('the buzzes stay short: at most 150 ms in all', () => {
  for (const p of Object.values(VIBRATION)) assert.ok((Array.isArray(p) ? p : [p]).reduce((a, b) => a + b, 0) <= 150, String(p));
});

test('a send and an Agree tap the phone: success on send, success on Agree, warning on Object', () => {
  const read = (f: string) => readFileSync(new URL(`../app/m/${f}`, import.meta.url), 'utf8');
  const chat = read('chat.tsx');
  const send = chat.slice(chat.indexOf("api('/api/messages', { method: 'POST'"));
  assert.match(send.slice(0, 600), /haptic\('success'\)/, 'chat: after a message is sent');
  for (const f of ['needs-me.tsx', 'decision.tsx']) assert.match(read(f), /haptic\(stance === 'agree' \? 'success' : 'warning'\)/, f);
});

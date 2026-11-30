// Links to the exact message on the phone (card rm_15ec51f758f911b4): «Link» on a message copies
// the hub's link to it, and /m?msg= loads an older message itself instead of handing off to the hub.
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { test } from 'vitest';
import { messageLink, withOlderPage } from '../lib/phone';

const ids = (list: { id: number }[]) => list.map((m) => m.id);
const msgs = (...list: number[]) => list.map((id) => ({ id }));

test('«Link» copies the same link as on the hub page', () => {
  assert.equal(messageLink('https://hub.example.com', 966), 'https://hub.example.com/?msg=966');
});

test('the older page goes in front of the latest, nothing dropped, with «Newer messages» where some were left out', () => {
  // A full page from #2 on (40 messages would be loaded; here 3 stand for a full one) that ends before the latest begin.
  assert.deepEqual(withOlderPage(msgs(2, 3, 4), msgs(100, 101), true), { list: msgs(2, 3, 4, 100, 101), gapBefore: 100 });
  // A short page reached the newest: no gap, and an overlap is one list by id.
  assert.deepEqual(withOlderPage(msgs(90, 95, 100), msgs(95, 100, 101), false), { list: msgs(90, 95, 100, 101), gapBefore: null });
  assert.deepEqual(withOlderPage(msgs(90, 95), msgs(100, 101), false).gapBefore, null, 'short page: those were all the messages in between');
  // A full page that overlaps the latest: no gap.
  assert.equal(withOlderPage(msgs(90, 95, 100), msgs(100, 101), true).gapBefore, null);
  // No older page: the latest as they are.
  assert.deepEqual(withOlderPage([], msgs(100, 101), true), { list: msgs(100, 101), gapBefore: null });
  // Many latest messages beyond the chat's usual 200 are all kept while an older page is shown.
  const latest = msgs(...Array.from({ length: 250 }, (_, i) => 1000 + i));
  assert.equal(ids(withOlderPage(msgs(1, 2), latest, true).list).length, 252);
});

test('the chat loads the page from the linked message on, once per link, and keeps the hand-off for one not in Main', () => {
  const chat = readFileSync(new URL('../app/m/chat.tsx', import.meta.url), 'utf8');
  assert.match(chat, /api\(`\/api\/messages\?room=\$\{MAIN_ROOM\}&since=\$\{focus - 1\}&limit=\$\{LIMIT\}&polls=1`\)/, 'from the linked message on, in Main');
  assert.match(chat, /if \(!loaded \|\| focus === null \|\| inLatest \|\| askedFor\.current === focus\) return;/, 'only after the first load, only when it is not among the latest, once per link');
  assert.match(chat, /if \(focusNow\.current === focus\) setOlder\(next\);/, 'an answer for a link no longer shown is dropped');
  assert.match(chat, /if \(got\.some\(\(m\) => m\.id === focus\)\) next = \{ focus, status: 'found'/, 'found only when the page holds the linked message');
  assert.match(chat, /isn't in Main here \(it may be in another room\)\. <a href=\{hubMessageHref\(focus\)\}/, 'not in Main: the full hub, which knows every room');
  assert.match(chat, /\{shown\.list\.map\(\(m\) => \{/);
  assert.match(chat, /shown\.gapBefore === m\.id \? <li role="separator"[^>]*>Newer messages<\/li>/);
  assert.match(chat, /setOlder\(\(o\) => \(o \? \{ \.\.\.o, list: o\.list\.map\(\(x\) => \(x\.id === m\.id \? \{ \.\.\.x, poll \} : x\)\) \} : o\)\);/, 'a vote on an older poll shows');
});

test("«Link» sits in every bubble's header line and copies messageLink; «Copied» or «Not copied» for a moment", () => {
  const chat = readFileSync(new URL('../app/m/chat.tsx', import.meta.url), 'utf8');
  assert.match(chat, /#\{m\.id\} ·\{' '\}\n\s+<button type="button" onClick=\{\(\) => void copyLink\(m\.id\)\}/);
  assert.match(chat, /copyText\(messageLink\(window\.location\.origin, id\)\)/);
  assert.match(chat, /\{linked\?\.id === m\.id \? \(linked\.ok \? 'Copied' : 'Not copied'\) : 'Link'\}/);
  const ui = readFileSync(new URL('../app/m/ui.tsx', import.meta.url), 'utf8');
  assert.match(ui, /navigator\.clipboard\.writeText\(text\)[\s\S]*document\.execCommand\('copy'\)/, 'the clipboard, else the older copy command');
});

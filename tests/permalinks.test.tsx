// Links that open the exact message (card rm_15ec51f758f911b4, slice 1): «/?msg=966» on the hub's
// page, and «Link» on a message, which copies it.
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { strict as assert } from 'node:assert';
import { test } from 'vitest';
import { CopyLinkButton, copyMessageLink } from '../app/copy-link';
import { messageIdOfHash, messageIdOfSearch, messagePermalink, withoutMessageParam } from '../app/links';

test('«?msg=966» names a message; anything else names none', () => {
  assert.equal(messageIdOfSearch('?msg=966'), 966);
  assert.equal(messageIdOfSearch('?room=calm&msg=12'), 12);
  assert.equal(messageIdOfSearch('msg=7'), 7);
  for (const bad of ['', '?msg=', '?msg=0', '?msg=-3', '?msg=12abc', '?msg=1.5', '?msg=1234567890', '?m=966']) assert.equal(messageIdOfSearch(bad), null, bad);
  assert.equal(messageIdOfHash('#m-966'), 966, 'the «#966» links from the roadmap still work');
});

test('the address loses only its «msg» part, so a reload stays put and the link works again', () => {
  assert.equal(withoutMessageParam('/', '?msg=966'), '/');
  assert.equal(withoutMessageParam('/', '?room=calm&msg=966'), '/?room=calm');
  assert.equal(withoutMessageParam('/', '?msg=966', '#m-966'), '/#m-966');
  assert.equal(withoutMessageParam('/', ''), '/');
});

test('«Link» copies the hub\'s address at that message; without a clipboard it says so', async () => {
  assert.equal(messagePermalink('https://hub.example.com', 966), 'https://hub.example.com/?msg=966');
  const copied: string[] = [];
  assert.equal(await copyMessageLink(async (t) => { copied.push(t); }, 'https://hub.example.com', 42), 'copied');
  assert.deepEqual(copied, ['https://hub.example.com/?msg=42']);
  assert.equal(await copyMessageLink(async () => { throw new Error('denied'); }, 'https://hub.example.com', 42), 'failed');
});

test('the button: «Link», named for its message, in the message\'s action row after Reply and Quote', () => {
  const html = renderToStaticMarkup(<CopyLinkButton messageId={966} className="x" origin="https://hub.example.com" copy={async () => {}} />);
  assert.match(html, /^<button type="button" aria-label="Copy a link to message #966" title="Copy a link to message #966" class="x">Link<\/button>$/);
  const pane = readFileSync(new URL('../app/pane.tsx', import.meta.url), 'utf8');
  const row = pane.slice(pane.indexOf('<ReplyButton'), pane.indexOf('<CopyLinkButton') + 80);
  assert.ok(row.indexOf('<QuoteMessageButton') > 0 && row.includes('<CopyLinkButton messageId={m.id}'), 'Reply, Quote, then Link');
});

test('the page goes to a «?msg=» message as it does for «#m-»: the same goToMessage, then the mark is dropped', () => {
  const page = readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /messageIdOfHash\(hash\) \?\? messageIdOfSearch\(search\)/);
  assert.match(page, /replaceState\(null, '', withoutMessageParam\(pathname, search\)\);\n\s+void goToMessage\(id\);/);
});

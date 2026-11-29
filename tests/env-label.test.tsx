// Which hub this is, at a glance (#1668–#1670).
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { envLabelFor } from '../lib/env-label';
import { EnvBadgeView } from '../app/env-badge';

test('from the address: playground amber, live green, local amber; the demo and others none', () => {
  assert.deepEqual(envLabelFor('collab-hub-git-playground-amberleaf.vercel.app'), { text: 'Playground', tone: 'test' });
  assert.deepEqual(envLabelFor('collab-hub-git-test-amberleaf.vercel.app'), { text: 'Live', tone: 'live' });
  assert.deepEqual(envLabelFor('localhost'), { text: 'Local', tone: 'test' });
  assert.equal(envLabelFor('trialog-demo.vercel.app'), null);
  assert.equal(envLabelFor('hub.example.com'), null);
});

test('TRIALOG_ENV_LABEL overrides the address; «-» turns the label off; «Live» is green', () => {
  assert.deepEqual(envLabelFor('hub.example.com', 'Staging'), { text: 'Staging', tone: 'test' });
  assert.deepEqual(envLabelFor('hub.example.com', 'live'), { text: 'live', tone: 'live' });
  assert.equal(envLabelFor('collab-hub-git-playground-amberleaf.vercel.app', '-'), null);
  assert.equal(envLabelFor('x', 'a'.repeat(40))?.text.length, 20);
});

test('the badge: green for live, amber otherwise, nothing without a label', () => {
  assert.match(renderToStaticMarkup(<EnvBadgeView label={{ text: 'Live', tone: 'live' }} />), /data-env="live"[^>]*>Live</);
  assert.match(renderToStaticMarkup(<EnvBadgeView label={{ text: 'Playground', tone: 'test' }} />), /not the live one/);
  assert.equal(renderToStaticMarkup(<EnvBadgeView label={null} />), '');
});

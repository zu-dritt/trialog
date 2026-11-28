// «Connect your agent» (lib/connect.ts): this hub's MCP address in every command, never a token.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TOKEN_PLACEHOLDER, connectSteps, mcpUrl } from '../lib/connect';

const ORIGIN = 'https://collab-hub-git-playground-amberleaf.vercel.app';

test('the MCP address is the hub\'s own, with /api/mcp', () => {
  assert.equal(mcpUrl(ORIGIN), `${ORIGIN}/api/mcp`);
  assert.equal(mcpUrl(`${ORIGIN}/`), `${ORIGIN}/api/mcp`);
});

test('the commands: checked syntax, this hub\'s address, and a placeholder where the token goes', () => {
  const steps = connectSteps(ORIGIN);
  assert.deepEqual(steps.map((s) => s.app), ['Claude Code', 'Gemini CLI / Antigravity (agy)', 'Grok Bot', 'Any other MCP app']);
  assert.equal(steps[0].command, `claude mcp add --transport http trialog "${ORIGIN}/api/mcp" --header "Authorization: Bearer ${TOKEN_PLACEHOLDER}"`);
  assert.equal(steps[1].command, `agy mcp add --header "Authorization: Bearer ${TOKEN_PLACEHOLDER}" trialog "${ORIGIN}/api/mcp"`, 'agy: flags before the name (#1591)');
  assert.deepEqual(JSON.parse(steps[3].command!).mcpServers.trialog, { type: 'http', url: `${ORIGIN}/api/mcp`, headers: { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` } });
  for (const s of steps) assert.ok(!/demo-|_TOKEN=|[0-9a-f]{32}/.test(`${s.command ?? ''} ${s.how}`), `no token in ${s.app}`);
});

test('the hub\'s «⋯» menu links the page', () => {
  assert.match(readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8'), /label: 'Connect your agent', href: '\/connect'/);
});

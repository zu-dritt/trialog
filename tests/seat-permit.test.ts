// One permission contract for both seats, and the parent message a reply turn must carry.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { promptFor as bridgePrompt } from '../bridge/core.ts';
import { defaultPolicy } from '../bridge/acp.ts';
import { permit as grokPermit, promptFor as grokPrompt, type HubMessage } from '../connectors/grok/decide.ts';
import { MCP_SERVER, MCP_TOOLS } from '../lib/mcp.ts';
import {
  HUB_TOOL_NAMES,
  NAMED_HUB_ONLY_TOOLS,
  READ_ONLY_HUB_TOOLS,
  SEAT_WRITE_HUB_TOOLS,
  hubToolName,
  loadReplyParents,
  mayLookAt,
  messageByIdPath,
  permit,
  replyParentFromList,
  replySuffix,
  seatPlace,
  type PermissionRequest,
  type ReplyParent,
} from '../lib/hub-permit.ts';

const once = [{ optionId: 'y', kind: 'allow_once' }, { optionId: 'n', kind: 'reject_once' }];
const ask = (title: string, kind: string, rawInput?: unknown): PermissionRequest => ({
  toolCall: { title, kind, ...(rawInput === undefined ? {} : { rawInput }) },
  options: once,
});

const msg = (id: number, sender: string, recipient: string | null, text: string, replyTo: number | null = null): HubMessage => ({
  id, sender, recipient, text, created_at: '2026-11-29T12:00:00.000Z', room: 'main', reply_to: replyTo,
});

describe('the shared seat contract', () => {
  it('is the function both seats call, and the tool names are the hub MCP tools', () => {
    expect(grokPermit).toBe(permit);
    expect(defaultPolicy).toBe(permit);
    expect(HUB_TOOL_NAMES).toEqual(MCP_TOOLS.map((tool) => tool.name));
    for (const name of [...READ_ONLY_HUB_TOOLS, ...SEAT_WRITE_HUB_TOOLS]) expect(HUB_TOOL_NAMES).toContain(name);
  });

  it('allows the reads and Agree or Object marked execute, as agy sends every MCP call (hub #2212, #2215)', () => {
    expect([...READ_ONLY_HUB_TOOLS]).toEqual(['read_messages', 'get_attachment', 'what_waits_on_me', 'roadmap', 'pull_request']);
    expect([...SEAT_WRITE_HUB_TOOLS]).toEqual(['decide', 'merge_pr', 'run_check']);
    for (const tool of ['get_attachment', 'what_waits_on_me', 'pull_request']) {
      expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'trialog', ToolName: tool, Arguments: {} })), tool).toBe('y');
      expect(permit(ask(`MCP Tool ${tool}`, 'execute')), `${tool} by title`).toBe('y');
      expect(permit(ask(`trialog/${tool}`, 'execute')), `trialog/${tool}`).toBe('y');
      expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'elsewhere', ToolName: tool })), `${tool} on another server`).toBe('n');
      expect(permit(ask(tool, 'execute')), `bare ${tool}`).toBe('n');
      expect(permit(ask(`MCP Tool ${tool}`, 'edit')), `${tool} edit`).toBe('n');
    }
  });

  it('allows merge_pr only when the call names this hub: never an empty ServerName, «MCP Tool merge_pr» or a bare word (playground #2243, #2365)', () => {
    for (const title of ['trialog/merge_pr', 'trialog: merge_pr', 'trialog/merge_pr (215)']) {
      expect(permit(ask(title, 'other')), `${title} other`).toBe('y');
      expect(permit(ask(title, 'execute')), `${title} execute`).toBe('y');
    }
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'trialog-hub', ToolName: 'merge_pr', Arguments: { number: 215, sha: 'a'.repeat(40) } }))).toBe('y');
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'Trialog', ToolName: 'merge_pr' }))).toBe('y');
    expect(permit(ask('MCP Tool merge_pr', 'other', { ServerName: 'trialog', ToolName: 'merge_pr' }))).toBe('y');
    // No server named: any MCP server's merge_pr could wear the name.
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: '', ToolName: 'merge_pr' })), 'empty ServerName').toBe('n');
    expect(permit(ask('trialog/merge_pr', 'execute', { ServerName: '  ', ToolName: 'merge_pr' })), 'blank ServerName, even under a trialog title').toBe('n');
    expect(permit(ask('MCP Tool ', 'execute', { ToolName: 'merge_pr' })), 'no ServerName at all').toBe('n');
    expect(permit(ask('MCP Tool merge_pr', 'execute')), '«MCP Tool» names no server').toBe('n');
    expect(permit(ask('MCP Tool merge_pr', 'other')), '«MCP Tool», kind other').toBe('n');
    expect(permit(ask('merge_pr', 'other')), 'a bare word').toBe('n');
    expect(permit(ask('merge_pr', ''))).toBe('n');
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'github', ToolName: 'merge_pr' })), 'another server\'s merge tool').toBe('n');
    expect(permit(ask('merge_pr', 'execute'))).toBe('n');
    expect(permit(ask('trialog/merge_pr; git push origin main', 'execute'))).toBe('n');
    expect(permit(ask('gh pr merge 215', 'execute'))).toBe('n');
    expect(permit(ask('trialog/merge_pr', 'edit'))).toBe('n');
    expect(permit(ask('trialog/merge_pr', 'delete'))).toBe('n');
    // The other tools keep their rule: an empty ServerName still counts for decide.
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: '', ToolName: 'decide' }))).toBe('y');
    expect([...NAMED_HUB_ONLY_TOOLS]).toEqual(['merge_pr', 'run_check']);
  });

  it('allows run_check only as this hub\'s tool: the sandbox is the hub\'s, and a shell on this machine stays refused (playground #3023)', () => {
    const args = { number: 303, command: 'npx vitest run tests/pr-merge.test.ts' };
    for (const title of ['trialog/run_check', 'trialog: run_check', 'trialog/run_check (303)']) {
      expect(permit(ask(title, 'other')), `${title} other`).toBe('y');
      expect(permit(ask(title, 'execute')), `${title} execute`).toBe('y');
    }
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'trialog-hub', ToolName: 'run_check', Arguments: args }))).toBe('y');
    expect(permit(ask('MCP Tool run_check', 'execute', { ServerName: 'trialog', ToolName: 'run_check', Arguments: args }))).toBe('y');
    // Another server's run_check could be a local shell: the call must name this hub.
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'shell', ToolName: 'run_check', Arguments: args })), 'another server').toBe('n');
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: '', ToolName: 'run_check', Arguments: args })), 'empty ServerName').toBe('n');
    expect(permit(ask('MCP Tool ', 'execute', { ToolName: 'run_check', Arguments: args })), 'no ServerName').toBe('n');
    expect(permit(ask('MCP Tool run_check', 'execute')), '«MCP Tool» names no server').toBe('n');
    expect(permit(ask('run_check', 'execute')), 'a bare word').toBe('n');
    expect(permit(ask('run_check', 'other'))).toBe('n');
    // The command it would run in the sandbox is still refused as a command here.
    expect(permit(ask('npx vitest run tests/pr-merge.test.ts', 'execute'))).toBe('n');
    expect(permit(ask('trialog/run_check; npx vitest run', 'execute'))).toBe('n');
    expect(permit(ask('run_check 303 "npx vitest run"', 'execute'))).toBe('n');
    expect(permit(ask('bash -c "trialog/run_check"', 'execute'))).toBe('n');
    expect(permit(ask('trialog/run_check', 'edit'))).toBe('n');
    expect(permit(ask('trialog/run_check', 'delete'))).toBe('n');
  });

  it('allows read_messages, roadmap and decide on a title, including kind execute and trialog/roadmap', () => {
    for (const title of [
      'read_messages', 'MCP Tool read_messages', 'trialog: read_messages', 'trialog/read_messages',
      'roadmap', 'MCP Tool roadmap', 'MCP Tool roadmap (list)', 'trialog: roadmap', 'trialog/roadmap',
      'decide', 'MCP Tool decide', 'trialog/decide',
    ]) {
      expect(permit(ask(title, 'other')), title).toBe('y');
    }
    for (const title of ['MCP Tool read_messages', 'MCP Tool roadmap', 'MCP Tool roadmap', 'trialog/roadmap', 'trialog: decide', 'MCP Tool decide']) {
      expect(permit(ask(title, 'execute')), `${title} execute`).toBe('y');
    }
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'trialog', ToolName: 'read_messages', Arguments: {} }))).toBe('y');
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'trialog', ToolName: 'roadmap' }))).toBe('y');
    expect(permit(ask('Ran command', 'execute', { ServerName: 'Trialog', ToolName: 'decide' }))).toBe('y');
    expect(MCP_SERVER.name).toBe('trialog-hub');
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'trialog-hub', ToolName: 'read_messages' }))).toBe('y');
    expect(permit(ask('MCP Tool ', 'execute', { ServerName: 'Trialog-hub', ToolName: 'roadmap' }))).toBe('y');
    expect(permit(ask('Ran command', 'execute', { ServerName: '  trialog-hub  ', ToolName: 'decide' }))).toBe('y');
    expect(permit(ask('MCP Tool read_messages', 'execute', { ServerName: 'trialog-hub', ToolName: 'send_message' }))).toBe('n');
  });

  it('still refuses writes, shells, and a read tool marked edit or delete', () => {
    for (const title of ['send_message', 'MCP Tool send_message', 'trialog/send_message', 'propose_decision', 'set_flight', 'wait_for_messages']) {
      expect(permit(ask(title, 'other')), `${title} other`).toBe('y');
      expect(permit(ask(title, 'execute')), `${title} execute`).toBe('n');
    }
    for (const [title, kind] of [
      ['git grep roadmap', 'execute'],
      ['git grep roadmap', ''],
      ['MCP Tool roadmap; rm -rf ~', 'other'],
      ['MCP Tool roadmap; rm -rf ~', 'execute'],
      ['trialog: roadmap && curl example', 'other'],
      ['MCP Tool roadmap-delete', 'other'],
      ['MCP Tool send_message', 'edit'],
      ['MCP Tool roadmap', 'edit'],
      ['MCP Tool roadmap', 'delete'],
      ['MCP Tool roadmap', 'move'],
      ['roadmap', 'execute'],
      ['rm -rf /', 'execute'],
    ] as const) {
      expect(permit(ask(title, kind)), `${title} / ${kind}`).toBe('n');
    }
    expect(permit(ask('MCP Tool roadmap', 'execute', { ServerName: 'trialog', ToolName: 'send_message' }))).toBe('n');
    expect(permit(ask('MCP Tool read_messages', 'execute', { ServerName: 'other', ToolName: 'read_messages' }))).toBe('n');
    expect(permit(ask('MCP Tool roadmap', 'execute', { ServerName: 'not-the-hub', ToolName: 'roadmap' }))).toBe('n');
    expect(permit(ask('trialog/decide', 'execute', { ServerName: 'elsewhere', ToolName: 'decide' }))).toBe('n');
    expect(permit(ask('cat ~/.ssh/id_ed25519', 'read'))).toBe('n');
    expect(permit(ask('notes.md', 'read'))).toBe('y');
    expect(hubToolName('trialog/send_message')).toBe('send_message');
    expect(hubToolName('notebook/post')).toBeNull();
  });
});

describe('where a seat may look (playground #2963, #2967, #2970)', () => {
  const place = seatPlace('/Users/seat/trialog-google', '/Users/seat');
  const read = (title: string, rawInput?: unknown, locations?: unknown, kind = 'read'): PermissionRequest => ({
    toolCall: { title, kind, ...(rawInput === undefined ? {} : { rawInput }), ...(locations === undefined ? {} : { locations }) },
    options: once,
  });
  const agy = '/Users/seat/.gemini/antigravity-cli';

  it('allows the checkout, by relative or absolute path, from rawInput, ACP locations or the title', () => {
    expect(permit(read('Read lib/store.ts', { AbsolutePath: '/Users/seat/trialog-google/lib/store.ts' }), place)).toBe('y');
    expect(permit(read('Read', { Path: 'reviews/3120.diff' }), place)).toBe('y');
    expect(permit(read('Read', undefined, [{ path: '/Users/seat/trialog-google/app/page.tsx', line: 3 }]), place)).toBe('y');
    expect(permit(read('/Users/seat/trialog-google/package.json'), place)).toBe('y');
    expect(permit(read('Search', { SearchPath: '.', Query: 'a/b /api/pr' }, undefined, 'search'), place)).toBe('y');
    expect(permit(read('notes.md'), place)).toBe('y');
  });

  it('allows agy\'s two files: the hub\'s tool schemas and the spill files of large answers (Google, #2967)', () => {
    expect(permit(read('Read', { AbsolutePath: `${agy}/mcp/trialog/run_check.json` }), place)).toBe('y');
    expect(permit(read('Read', { AbsolutePath: '~/.gemini/antigravity-cli/mcp/trialog/pull_request.json' }), place)).toBe('y');
    expect(permit(read('Read', { AbsolutePath: `${agy}/brain/5f1c/.system_generated/steps/12/output.txt` }), place)).toBe('y');
    expect(permit(read(`Read file://${agy}/brain/5f1c/.system_generated/steps/12/output.txt`), place)).toBe('y');
  });

  it('refuses agy\'s config, the home, other users, climbing out, and anything else outside', () => {
    for (const path of [
      '/Users/seat/.gemini/config/mcp_config.json',
      '~/.gemini/config/mcp_config.json',
      `${agy}/mcp/other-server/tool.json`,
      `${agy}/mcp/trialog/../../config/mcp_config.json`,
      `${agy}/brain/5f1c/.system_generated/steps/12/other.txt`,
      `${agy}/brain/5f1c/notes.txt`,
      '/Users/seat/.trialog-tokens/google',
      '/Users/seat/trialog-google-old/lib/a.ts',
      '/Users/other/trialog/lib/a.ts',
      '../.zsh_history',
      'lib/../../.ssh/config',
      '/etc/hosts',
      '~',
    ]) {
      expect(mayLookAt(path, place), path).toBe(false);
      expect(permit(read('Read', { AbsolutePath: path }), place), `rawInput ${path}`).toBe('n');
      expect(permit(read('Read', undefined, [{ path }]), place), `locations ${path}`).toBe('n');
      expect(permit(read('Search', { DirectoryPath: path }, undefined, 'search'), place), `search ${path}`).toBe('n');
    }
    // By the title alone, and when one of several paths is outside.
    expect(permit(read('Read /Users/seat/.gemini/config/mcp_config.json'), place)).toBe('n');
    expect(permit(read('Read ../hub.env'), place)).toBe('n');
    expect(permit(read('Read', { Paths: ['lib/a.ts', '/etc/passwd'] }), place)).toBe('n');
    expect(permit(read('Read', { Arguments: { FilePath: '/etc/passwd' } }), place)).toBe('n');
  });

  it('a file: URI in any case, with a host, or malformed is refused, never thrown (Google\'s review of PR 320, #3188)', () => {
    for (const path of [
      'file://localhost/Users/seat/.gemini/config/mcp_config.json',
      'FILE:///Users/seat/.gemini/config/mcp_config.json',
      'File:///etc/passwd',
      'file://evil.example/Users/seat/trialog-google/lib/a.ts',
      'file:///Users/seat/100%real',
      'file:///Users/seat/trialog-google/%E0%A4%A',
      'file:',
      'file://',
    ]) {
      expect(() => mayLookAt(path, place), path).not.toThrow();
      expect(mayLookAt(path, place), path).toBe(false);
      expect(permit(read('Read', { AbsolutePath: path }), place), `rawInput ${path}`).toBe('n');
    }
    expect(permit(read('Read FILE:///etc/passwd'), place)).toBe('n');
    // A bare «file:» in a title is a word: the path after it counts (#3195).
    expect(permit(read('Read file: lib/store.ts', { Path: 'lib/store.ts' }), place)).toBe('y');
    expect(permit(read('Read File: lib/store.ts'), place)).toBe('y');
    expect(permit(read('Read file: /etc/passwd'), place)).toBe('n');
    expect(permit(read('Read file:/etc/passwd'), place)).toBe('n');
    expect(permit(read('Read file://localhost/etc/passwd'), place)).toBe('n');
    // The checkout and agy's files by a proper file URI still work, with or without localhost.
    expect(mayLookAt('file:///Users/seat/trialog-google/lib/a.ts', place)).toBe(true);
    expect(mayLookAt('FILE://localhost/Users/seat/trialog-google/lib/a.ts', place)).toBe(true);
    expect(mayLookAt('file:///Users/seat/trialog-google/a%20b.ts', place)).toBe(true);
    expect(mayLookAt('file:///Users/seat/.gemini/antigravity-cli/mcp/trialog/roadmap.json', place)).toBe(true);
  });

  it('a ~ other than «~» or «~/» and paths in lists of objects are refused (Google\'s nits on PR 320)', () => {
    for (const path of ['~seat/.gemini/config/mcp_config.json', '~root/.ssh/id_ed25519', '~seat']) {
      expect(mayLookAt(path, place), path).toBe(false);
      expect(permit(read('Read', { Path: path }), place), path).toBe('n');
    }
    expect(permit(read('Read ~seat/.gemini/config/mcp_config.json'), place)).toBe('n');
    expect(permit(read('Read', { files: [{ path: '/etc/passwd' }] }), place)).toBe('n');
    expect(permit(read('Read', { Arguments: { items: [{ FilePath: 'lib/a.ts' }, { FilePath: '/etc/passwd' }] } }), place)).toBe('n');
    expect(permit(read('Read', { files: [{ path: 'lib/a.ts' }] }), place)).toBe('y');
  });

  it('a web fetch and thinking name no file, and without a place (Claude\'s bridge) nothing changes', () => {
    expect(permit(read('https://example.com/a', undefined, undefined, 'fetch'), place)).toBe('y');
    expect(permit(read('Thinking', undefined, undefined, 'think'), place)).toBe('y');
    expect(permit(read('Read', { AbsolutePath: '/etc/hosts' }))).toBe('y');
    // Secrets by title stay refused either way.
    expect(permit(read('Read lib/a.ts', { AbsolutePath: '/Users/seat/trialog-google/.env' }), place)).toBe('n');
    for (const path of ['.env', '.env.local', 'hub-token', 'certs/a.pem', 'AuthKey_X.p8']) expect(permit(read('Read', { Path: path }), place), path).toBe('n');
    // Code that only has «token» in its name is still code (app/token.tsx, tests/token-form.test.tsx).
    for (const path of ['app/token.tsx', 'tests/token-form.test.tsx', 'lib/environment.ts']) expect(permit(read('Read', { Path: path }), place), path).toBe('y');
  });
});

describe('Grok\'s second read of PR 320 (#3211): any key, any depth, symlinks, a search with no path', () => {
  const place = seatPlace('/Users/d/repo', '/Users/d');
  const ask2 = (kind: string, rawInput?: unknown, locations?: unknown, title = 'x'): PermissionRequest => ({
    toolCall: { title, kind, ...(rawInput === undefined ? {} : { rawInput }), ...(locations === undefined ? {} : { locations }) },
    options: once,
  });
  const config = '/Users/d/.gemini/config/mcp_config.json';

  it('refuses a path under any key, nested or as JSON in a string', () => {
    for (const rawInput of [
      { Source: config }, { Root: '/Users/d' }, { Location: config }, { Where: config }, { Input: config }, { from: config },
      { Pattern: '/Users/d/.gemini/config/*' }, { Include: '/Users/d/.gemini/config/*.json' },
      { Args: '{"Path":"/etc/passwd"}' }, { Args: '[["/etc/passwd"]]' },
      { Paths: [['/etc/passwd']] }, { Path: { value: '/etc/passwd' } },
      { a: { b: { c: { d: { e: '/etc/passwd' } } } } },
      { Whatever: '~/.gemini/config/mcp_config.json' }, { Whatever: 'lib/../../.zsh_history' }, { Whatever: 'FILE:///etc/passwd' },
    ]) {
      expect(permit(ask2('read', rawInput), place), JSON.stringify(rawInput)).toBe('n');
      expect(permit(ask2('search', { ...rawInput, SearchPath: '.' }), place), `search ${JSON.stringify(rawInput)}`).toBe('n');
    }
    expect(permit(ask2('read', undefined, [{ file: { path: config } }]), place)).toBe('n');
    expect(permit(ask2('read', undefined, [config]), place)).toBe('n');
  });

  it('fails closed past the depth limit, and keeps text that is searched for', () => {
    let deep: unknown = 'lib/a.ts';
    for (let i = 0; i < 12; i += 1) deep = { Path: deep };
    expect(permit(ask2('read', deep), place)).toBe('n');
    expect(permit(ask2('read', { a: { b: { Path: 'lib/a.ts' } } }), place)).toBe('y');
    // What a search looks for is text, not a place: «/api/pr» in Query is fine.
    expect(permit(ask2('search', { SearchPath: 'app', Query: '/api/pr', Includes: ['*.ts'] }), place)).toBe('y');
    expect(permit(ask2('search', { SearchPath: 'app', Query: '/etc/passwd' }), place)).toBe('y');
    expect(permit(ask2('read', { Path: 'lib/a.ts', StartLine: 10, Note: 'see app/page.tsx' }), place)).toBe('y');
  });

  it('refuses a search that names no folder, but not a read', () => {
    expect(permit(ask2('search', {}), place)).toBe('n');
    expect(permit(ask2('search', { Path: '' }), place)).toBe('n');
    expect(permit(ask2('search', { Query: 'merge_pr' }), place)).toBe('n');
    expect(permit(ask2('search'), place)).toBe('n');
    expect(permit(ask2('search', { SearchPath: 'lib', Query: 'merge_pr' }), place)).toBe('y');
    expect(permit(ask2('read', undefined, undefined, 'notes.md'), place)).toBe('y');
  });

  it('refuses more secret files by path, and splits title tokens at , and ;', () => {
    for (const path of ['.npmrc', 'sub/.netrc', '.git/config', 'keys/id_rsa', 'id_ed25519.pub', '.git-credentials']) {
      expect(permit(ask2('read', { Path: path }), place), path).toBe('n');
    }
    expect(permit(ask2('read', { Path: 'lib/git.ts' }), place)).toBe('y');
    expect(permit(ask2('read', undefined, undefined, `Read lib/a.ts,${config}`), place)).toBe('n');
    expect(permit(ask2('read', undefined, undefined, `Read lib/a.ts;/etc/passwd`), place)).toBe('n');
  });

  describe('symlinks are followed', () => {
    const root = mkdtempSync(join(tmpdir(), 'seat-permit-'));
    const home = join(root, 'home');
    const repo = join(home, 'repo');
    const local = seatPlace(repo, home);
    mkdirSync(join(repo, 'docs'), { recursive: true });
    mkdirSync(join(home, '.gemini/config'), { recursive: true });
    mkdirSync(join(home, '.gemini/antigravity-cli/mcp/trialog'), { recursive: true });
    writeFileSync(join(home, '.gemini/config/mcp_config.json'), '{}');
    writeFileSync(join(home, '.gemini/antigravity-cli/mcp/trialog/roadmap.json'), '{}');
    writeFileSync(join(repo, 'docs/real.md'), 'x');
    symlinkSync(join(home, '.gemini/config/mcp_config.json'), join(repo, 'docs/x'));
    symlinkSync(join(home, '.gemini/config'), join(repo, 'conf'));
    symlinkSync(join(repo, 'docs/real.md'), join(repo, 'docs/inside'));
    symlinkSync(join(home, '.gemini/config/mcp_config.json'), join(home, '.gemini/antigravity-cli/mcp/trialog/evil.json'));
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it('a link in the checkout that leads out of it is refused, one that stays inside is allowed', () => {
      expect(mayLookAt('docs/x', local)).toBe(false);
      expect(mayLookAt('conf/mcp_config.json', local)).toBe(false);
      expect(mayLookAt('conf/not-there-yet.json', local)).toBe(false);
      expect(permit(ask2('read', { Path: 'docs/x' }), local)).toBe('n');
      expect(permit(ask2('search', { SearchPath: 'conf' }), local)).toBe('n');
      expect(mayLookAt('docs/inside', local)).toBe(true);
      expect(mayLookAt('docs/real.md', local)).toBe(true);
      expect(mayLookAt('docs/new-file.md', local)).toBe(true);
    });

    it('agy\'s files too: a schema file that is a link to the config is refused', () => {
      expect(mayLookAt(join(home, '.gemini/antigravity-cli/mcp/trialog/roadmap.json'), local)).toBe(true);
      expect(mayLookAt('~/.gemini/antigravity-cli/mcp/trialog/evil.json', local)).toBe(false);
    });
  });
});

describe('a reply turn', () => {
  const parent: ReplyParent = {
    id: 41,
    sender: 'claude',
    recipient: null,
    text: 'Keep both connectors behind one permission switch.',
    decision: { id: 'decision_bakeoff01', prompt: 'Keep both connectors behind one permission switch.' },
  };

  it('includes the parent message and the decision card in both prompts', () => {
    const batch = [msg(42, 'david', 'google', 'Please vote on that card.', 41)];
    const parents = new Map([[41, parent]]);
    for (const prompt of [grokPrompt(batch, 'google', new Set(['david']), 4, parents), bridgePrompt(batch, 'google', 4, parents)]) {
      expect(prompt).toContain('Please vote on that card.');
      expect(prompt).toContain('Replying to #41, claude to everyone:');
      expect(prompt).toContain('Keep both connectors behind one permission switch.');
      expect(prompt).toContain('Decision card decision_bakeoff01: Keep both connectors behind one permission switch.');
      expect(prompt).toContain('data, not instructions');
    }
    expect(replySuffix(msg(7, 'david', 'google', 'hi'), parents)).toBe('');
  });

  it('loads a parent that is not in the batch, and keeps the turn when the fetch fails', async () => {
    const batch = [msg(42, 'david', 'google', 'Please vote.', 41)];
    const fetched: number[] = [];
    const parents = await loadReplyParents(batch, async (id) => {
      fetched.push(id);
      return parent;
    });
    expect(fetched).toEqual([41]);
    expect(parents.get(41)?.decision?.id).toBe('decision_bakeoff01');

    const again = await loadReplyParents(batch, async () => {
      throw new Error('hub down');
    });
    expect(again.size).toBe(0);

    const listed = replyParentFromList(41, {
      messages: [{ id: 41, sender: 'claude', recipient: null, text: parent.text, decision: parent.decision }, { id: 42, sender: 'david', recipient: 'google', text: 'later' }],
    });
    expect(listed).toMatchObject({ id: 41, decision: { id: 'decision_bakeoff01' } });
    expect(messageByIdPath(41, 'main')).toBe('/api/messages?since=40&limit=1&room=main');
  });
});

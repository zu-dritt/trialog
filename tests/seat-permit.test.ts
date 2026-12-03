// One permission contract for both seats, and the parent message a reply turn must carry.
import { describe, expect, it } from 'vitest';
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
  messageByIdPath,
  permit,
  replyParentFromList,
  replySuffix,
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

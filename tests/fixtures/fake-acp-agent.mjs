// A stand-in ACP agent for the bridge's tests: answers initialize and session/new, and for each
// prompt sends a thought, a tool call (asking permission first) and some text, then ends the turn.
// A prompt containing «SILENT» ends with NO_REPLY; one containing «CRASH» exits the process.
// «EMPTY» asks to run a shell command and ends the turn with no text (the next prompt answers);
// «SENDS» reports a send_message call and ends with no text; «MUTE» does the same as «EMPTY» and keeps every later turn empty too.
import { createInterface } from 'node:readline';

const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
let nextId = 1000;
const waiting = new Map();
let prompts = 0;
let mute = false;

createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && !m.method) {
    waiting.get(m.id)?.(m.result);
    waiting.delete(m.id);
    return;
  }
  if (m.method === 'initialize') return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (m.method === 'session/new') return out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'fake-session' } });
  if (m.method === 'session/prompt') {
    prompts += 1;
    const text = m.params.prompt.map((p) => p.text).join('');
    if (text.includes('CRASH')) process.exit(3);
    const update = (u) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: u } });
    if (text.includes('SENDS')) {
      update({ sessionUpdate: 'tool_call', toolCallId: 't3', title: 'MCP Tool send_message', status: 'completed' });
      return out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    }
    if (text.includes('MUTE')) mute = true;
    if (mute || text.includes('EMPTY')) {
      const askId = nextId++;
      const answer = new Promise((r) => waiting.set(askId, r));
      out({ jsonrpc: '2.0', id: askId, method: 'session/request_permission', params: { sessionId: 'fake-session', toolCall: { toolCallId: 't2', title: 'git grep roadmap', kind: 'execute' }, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] } });
      await answer;
      return out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    }
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Reading the message.' } });
    const askId = nextId++;
    const answer = new Promise((r) => waiting.set(askId, r));
    out({ jsonrpc: '2.0', id: askId, method: 'session/request_permission', params: { sessionId: 'fake-session', toolCall: { toolCallId: 't1', title: 'trialog: roadmap', kind: 'other' }, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] } });
    const outcome = await answer;
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'trialog: roadmap', status: 'in_progress' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'trialog: roadmap', status: 'completed' });
    const ids = [...text.matchAll(/^#(\d+) /gm)].map((x) => x[1]);
    const parent = text.match(/Replying to #(\d+)/);
    const card = text.match(/Decision card (decision_[a-z0-9]+)/);
    const heard = [parent ? `parent #${parent[1]}` : '', card ? `card ${card[1]}` : ''].filter(Boolean).join(' ');
    const reply = text.includes('SILENT') ? 'NO_REPLY' : `Got ${ids.length ? ids.map((i) => `#${i}`).join(', ') : 'your check-in'} (turn ${prompts}, permission ${outcome.outcome.optionId ?? outcome.outcome.outcome})${heard ? ` ${heard}` : ''}.`;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(0, 5) } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(5) } });
    return out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } });
});

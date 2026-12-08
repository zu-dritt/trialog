// A stand-in ACP agent for the Grok connector's tests. One process, many turns.
// A prompt containing CRASH exits. SILENT ends with NO_REPLY. SLOW waits before answering.
// If LEAK_MARKER is set in the environment, the process writes LEAKED: the connector must strip it.
// SENDOK posts through the hub (as agy's own hub tool would) and reports send_message completed,
// with a tool_call_update that carries only the id and status, as real ACP does. SENDFAIL is granted
// send_message but the call fails and nothing is posted. SENDHIDDEN posts under a tool title the
// connector does not know (`notebook/post`, not a hub tool). All three end the turn with no text; with HANG as well, they post and
// then never end the turn; with TALK as well, they end it with a final text («Merged, all done.»).
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = process.env.GROK_STANDIN_LOG;
const note = (line) => {
  if (log) appendFileSync(log, `${line}\n`);
};

note(process.env.LEAK_MARKER ? 'LEAKED' : 'clean');
if (process.env.GROK_STANDIN_IGNORE_TERM === '1') {
  process.on('SIGTERM', () => note('term'));
}

const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let nextId = 1000;
const waiting = new Map();
let prompts = 0;
let inflight = null;

createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && !message.method) {
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
    return;
  }
  if (message.method === 'initialize') {
    out({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (message.method === 'session/new') {
    out({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'grok-standin' } });
    return;
  }
  if (message.method === 'session/cancel') {
    if (inflight !== null) {
      const id = inflight;
      inflight = null;
      out({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (message.method === 'session/prompt') {
    prompts += 1;
    note('prompt');
    inflight = message.id;
    const text = message.params.prompt.map((part) => part.text).join('');
    if (text.includes('CRASH')) process.exit(3);
    if (text.includes('HANG') && !text.includes('SEND')) {
      note('hang');
      return;
    }
    if (text.includes('SLOW')) await new Promise((resolve) => setTimeout(resolve, 400));
    if (text.includes('TOOLGREP')) {
      const askId = nextId++;
      const answer = new Promise((resolve) => waiting.set(askId, resolve));
      out({
        jsonrpc: '2.0',
        id: askId,
        method: 'session/request_permission',
        params: {
          sessionId: 'grok-standin',
          toolCall: { toolCallId: 'g1', title: 'git grep roadmap', kind: 'execute' },
          options: [
            { optionId: 'always', kind: 'allow_always' },
            { optionId: 'once', kind: 'allow_once' },
            { optionId: 'no', kind: 'reject_once' },
          ],
        },
      });
      await answer;
      if (inflight === null) return;
      const id = inflight;
      inflight = null;
      out({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('SENDOK') || text.includes('SENDFAIL') || text.includes('SENDHIDDEN')) {
      const update = (sessionUpdate) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'grok-standin', update: sessionUpdate } });
      const replyTo = Number([...text.matchAll(/^#(\d+) /gm)].at(-1)?.[1] ?? 0);
      const hidden = text.includes('SENDHIDDEN');
      const title = hidden ? 'notebook/post' : 'MCP Tool send_message';
      if (!hidden) {
        const askId = nextId++;
        const answer = new Promise((resolve) => waiting.set(askId, resolve));
        out({
          jsonrpc: '2.0',
          id: askId,
          method: 'session/request_permission',
          params: {
            sessionId: 'grok-standin',
            toolCall: { toolCallId: 's1', title, kind: 'other' },
            options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
          },
        });
        await answer;
      }
      update({ sessionUpdate: 'tool_call', toolCallId: 's1', title, kind: 'other', status: 'pending' });
      if (text.includes('SENDFAIL')) {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'failed' });
      } else {
        await fetch(`${process.env.GROK_STANDIN_HUB}/api/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.GROK_STANDIN_HUB_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'ready', to: 'david', reply_to: replyTo }),
        });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'completed' });
      }
      if (text.includes('HANG')) {
        note('hang');
        return;
      }
      if (text.includes('TALK')) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Merged, all done.' } });
      if (inflight === null) return;
      const id = inflight;
      inflight = null;
      out({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (process.env.GROK_STANDIN_KEEP_QUIET === '1') {
      const id = inflight;
      inflight = null;
      out({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    const update = (sessionUpdate) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'grok-standin', update: sessionUpdate } });
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Reading.' } });
    const askId = nextId++;
    const answer = new Promise((resolve) => waiting.set(askId, resolve));
    out({
      jsonrpc: '2.0',
      id: askId,
      method: 'session/request_permission',
      params: {
        sessionId: 'grok-standin',
        toolCall: { toolCallId: 't1', title: 'trialog: roadmap', kind: 'other' },
        options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
      },
    });
    const outcome = await answer;
    if (inflight === null) return;
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'trialog: roadmap', status: 'in_progress' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'trialog: roadmap', status: 'completed' });
    const ids = [...text.matchAll(/^#(\d+) /gm)].map((match) => match[1]);
    const parent = text.match(/Replying to #(\d+)/);
    const card = text.match(/Decision card (decision_[a-z0-9]+)/);
    const heard = [parent ? `parent #${parent[1]}` : '', card ? `card ${card[1]}` : ''].filter(Boolean).join(' ');
    const reply = text.includes('SILENT')
      ? 'NO_REPLY'
      : `Got ${ids.length ? ids.map((id) => `#${id}`).join(', ') : 'your check-in'} (turn ${prompts})${heard ? ` ${heard}` : ''}.`;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(0, 4) } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(4) } });
    const id = inflight;
    inflight = null;
    out({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    void outcome;
    return;
  }
  if (message.id !== undefined) out({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } });
});

import { MAX_BODY_BYTES, RATE_LIMIT_PER_MIN, defaultRoomFor, parseLimit, parseMessageInput, parseRecipient, parseSince, recipientHint } from '../../../lib/core';
import { authenticate, error, json, readJson, roomError, roomFromQuery, safe } from '../../../lib/http';
import { SEARCH_LIMIT, parseQuery } from '../../../lib/search';
import { waitUntil } from '@vercel/functions';
import { loadRoster } from '../../../lib/participants';
import { AttachmentLinkError, ReadError, ReplyOnceError, ReplyTargetError, RoomError, getStore } from '../../../lib/store';
import { postGuardNotice } from '../../../lib/guard-hub';
import { notifyPushForMessage, schedulePush } from '../../../lib/push';
import { getWakeup } from '../../../lib/webhook';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// Room for the wake-up webhook job after the response: 2 s debounce plus two attempts of up to 5 s.
export const maxDuration = 60;

/** A switch in the query, such as `decisions=1`. Left out or 0: off. */
function parseSwitch(value: string | null): boolean | undefined {
  if (value === null || value === '' || value === '0' || value === 'false') return false;
  return value === '1' || value === 'true' ? true : undefined;
}

// GET /api/messages?since=<id>&to=<name>&limit=<n>&room=<id>
// Without `since`: the latest messages. With `since`: messages with a higher id, oldest first.
// Always includes the pinned decisions and who you are (derived from your token).
// Without `room`: the room `main`. Messages and pinned decisions are those of the one room.
// `room=all`: every room at once, each message saying which room it is in.
//
// GET /api/messages?q=<words>&to=<name>&decisions=1&pinned=1&limit=<n>&room=<id>
// Search: the messages that contain every word, newest first, as {me, messages}.
// Without `room`, a search looks in every room; each message says which room it is in.
// decisions=1: only decisions (DECISION: or an agreed card; pinned or not). pinned=1: only pinned ones.
export const GET = safe(async (request: Request) => {
  const [me, denied] = authenticate(request);
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  const since = parseSince(params.get('since'));
  if (since === undefined) return error(400, '"since" must be a message id (a whole number).');
  const { names } = loadRoster();
  const to = parseRecipient(params.get('to'), names);
  if (to === undefined) return error(400, recipientHint(names));
  const q = params.get('q');
  const limit = parseLimit(params.get('limit') || (q === null ? null : String(SEARCH_LIMIT)));
  if (limit === undefined) return error(400, '"limit" must be a whole number.');
  const store = await getStore();
  if (q !== null) {
    const query = parseQuery(q);
    if (!query.ok) return error(400, query.error);
    if (since !== null) return error(400, '"since" cannot be combined with "q": a search returns the newest matches first.');
    const decisions = parseSwitch(params.get('decisions'));
    if (decisions === undefined) return error(400, '"decisions" must be 1 or 0.');
    const pinned = parseSwitch(params.get('pinned'));
    if (pinned === undefined) return error(400, '"pinned" must be 1 or 0.');
    const [searched, noRoom] = await roomFromQuery(params, store, null);
    if (noRoom) return noRoom;
    return json({ me, messages: await store.search({ words: query.words, to, decisionsAmong: decisions ? names : null, pinned, limit, room: searched }) });
  }
  const [room, noRoom] = await roomFromQuery(params, store);
  if (noRoom) return noRoom;
  // The top-level polls, reactions, decisions, reads and wakes lists are opt-in (`?polls=1`,
  // `?reactions=1`, `?decisions=1`, `?reads=1`, `?wakes=1`). The page asks for the first four so a
  // since-poll still sees votes, reactions, decision-card changes and read positions on older
  // messages; the CLI, which polls every few seconds, leaves them off. Like the messages, these
  // lists are those of the room that was asked for. `markRead=1` records the highest message id in
  // this list as the caller's read position in that room (only forward). `wakes=1` is the delivery
  // status of wake-ups for the listed messages; it is not sent unless asked for.
  const includePolls = params.get('polls') === '1';
  const includeReactions = params.get('reactions') === '1';
  const includeDecisions = params.get('decisions') === '1';
  const includeReads = params.get('reads') === '1';
  const includeWakes = params.get('wakes') === '1';
  const markRead = parseSwitch(params.get('markRead'));
  if (markRead === undefined) return error(400, '"markRead" must be 1 or 0.');
  const [messages, pinned, polls, reactions, decisions, reads] = await Promise.all([
    store.list({ since, to, limit, room }),
    store.pinned(room),
    // Like the messages themselves, these lists are those of the room that was asked for.
    includePolls ? store.listPolls(room) : Promise.resolve(null),
    includeReactions ? store.listReactions(room) : Promise.resolve(null),
    includeDecisions ? store.listDecisions(room) : Promise.resolve(null),
    includeReads ? store.listReads(room) : Promise.resolve(null),
  ]);
  const wakes = includeWakes ? await store.listWakes(messages.map((m) => m.id)) : null;
  const extras = {
    ...(includePolls ? { polls } : {}),
    ...(includeReactions ? { reactions } : {}),
    ...(includeDecisions ? { decisions } : {}),
    ...(includeWakes ? { wakes } : {}),
  };
  if (markRead && messages.length) {
    // A position is per room. A list of one room moves that room's; a list of every room
    // (`room=all`) moves each room's to the highest id it has in this list.
    const highest = new Map<string, number>();
    for (const m of messages) highest.set(m.room, m.id);
    try {
      for (const upTo of highest.values()) await store.setReadPosition(me, upTo);
    } catch (e) {
      if (!(e instanceof ReadError)) throw e;
    }
    if (includeReads) {
      // The list should include the position just recorded.
      const latest = await store.listReads(room);
      return json({ me, messages, pinned, ...extras, reads: latest });
    }
  }
  return json({
    me,
    messages,
    pinned,
    ...extras,
    ...(includeReads ? { reads } : {}),
  });
});

// POST /api/messages {"text": "...", "to": "<name>", "attachments": ["att_…"], "reply_to": 45}
// The sender is the owner of the Bearer token; any "sender"/"from" in the body is ignored.
// "attachments" is optional: up to 4 of the sender's own uploads that no message links yet.
// "reply_to" is optional: the id of an existing message that this one answers.
// "room" is optional: without it the message goes to `main`, or, as a reply, to the room of the
// message it answers. One exception: an agent writing to an agent goes to Workshop (defaultRoomFor).
export const POST = safe(async (request: Request) => {
  const [me, denied] = authenticate(request);
  if (denied) return denied;
  const [body, bad] = await readJson(request, MAX_BODY_BYTES);
  if (bad) return bad;
  const input = parseMessageInput(body, loadRoster().names);
  if (!input.ok) return error(input.status, input.error);
  const store = await getStore();
  let message;
  try {
    // One reply per agent per message (1 Dec: a looping automation posted 28 near-identical replies).
    // A human is never held to it; an agent may reply again on purpose with "again": true.
    const { participants } = loadRoster();
    const human = participants.find((p) => p.name === me)?.kind === 'human';
    // An agent writing to an agent, with no room and no reply: Workshop, not Main (1 Dec).
    const defaultRoom = defaultRoomFor(me, input.recipient, input.text, participants);
    message = await store.add({ sender: me, recipient: input.recipient, text: input.text, pinned: input.pinned, attachments: input.attachments, reply_to: input.replyTo, room: input.room, defaultRoom, replyOnce: !human && !input.again });
  } catch (e) {
    // Nothing was stored: the message and its links are one transaction.
    if (e instanceof AttachmentLinkError) return error(e.reason === 'already linked' ? 409 : e.reason === 'not yours' ? 403 : 404, e.message);
    if (e instanceof ReplyTargetError) return error(404, e.message);
    if (e instanceof ReplyOnceError) return error(409, e.message);
    if (e instanceof RoomError) return roomError(e);
    throw e;
  }
  if (!message) {
    return error(429, `Rate limit: at most ${RATE_LIMIT_PER_MIN} messages per minute per sender. Wait a moment.`, { 'Retry-After': '60' });
  }
  // The loop and cost guard: the hub's notice when this message trips it (lib/guard-hub.ts).
  await postGuardNotice(store, message);
  // Wake the agents this message should wake, if they have a target registered (lib/webhook.ts), in the background. The sender's response never waits for the webhook or fails because of it.
  const job = getWakeup(store).onMessage(message);
  if (job) waitUntil(job);
  schedulePush(notifyPushForMessage(store, message));
  return json({ message }, 201);
});

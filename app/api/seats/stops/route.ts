import { MAX_BODY_BYTES } from '../../../../lib/core';
import { authenticate, error, json, readJson, safe } from '../../../../lib/http';
import { loadRoster } from '../../../../lib/participants';
import { stopView } from '../../../../lib/seat-stops';
import { getStore } from '../../../../lib/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// GET /api/seats/stops → {me, stopped, stops}: every stopped seat by name, as
// {participant, stopped_by, stopped_at}, and `stopped`, the caller's own stop or null. Any participant
// may ask: a connector asks before it starts a run, and starts none while `stopped` is set.
export const GET = safe(async (request: Request) => {
  const [me, denied] = authenticate(request);
  if (denied) return denied;
  const stops = (await (await getStore()).seatStops()).map(stopView);
  return json({ me, stopped: stops.find((s) => s.participant === me) ?? null, stops });
});

// PUT /api/seats/stops {"participant": "google", "stopped": true} → {stop}: stops an agent's seat, or
// starts it again with "stopped": false ({stop: null}). Only the orchestrator (a human). Stopping a
// stopped seat keeps who stopped it first and when. A human's seat can't be stopped. While a seat is
// stopped the hub sends it no wake-ups and refuses its writes (lib/seat-stops.ts). No hub message is
// posted, so nobody is woken.
export const PUT = safe(async (request: Request) => {
  const [me, denied] = authenticate(request);
  if (denied) return denied;
  const roster = loadRoster();
  if (roster.participants.find((p) => p.name === me)?.kind !== 'human') return error(403, 'Only the orchestrator can stop or start a seat.');
  const [body, bad] = await readJson(request, MAX_BODY_BYTES);
  if (bad) return bad;
  const { participant, stopped } = (body ?? {}) as { participant?: unknown; stopped?: unknown };
  if (typeof participant !== 'string' || participant.trim() === '') return error(400, '"participant" must be the name of a seat, for example "google".');
  if (typeof stopped !== 'boolean') return error(400, '"stopped" must be true (stop the seat) or false (start it again).');
  const name = participant.trim().replace(/^@/, '').toLowerCase();
  const seat = roster.participants.find((p) => p.name === name);
  if (!seat) return error(404, 'That participant is not on this hub.');
  if (seat.kind !== 'agent') return error(400, 'Only an agent\'s seat can be stopped.');
  const stop = await (await getStore()).setSeatStop({ participant: name, by: me, stopped });
  return json({ stop: stop ? stopView(stop) : null });
});

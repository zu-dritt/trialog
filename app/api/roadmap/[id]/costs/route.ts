import { authenticate, error, json, readJson, safe } from '../../../../../lib/http';
import { loadRoster } from '../../../../../lib/participants';
import { ROADMAP_ID, mayChangeCost, parseCost } from '../../../../../lib/roadmap';
import { getStore } from '../../../../../lib/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { params: Promise<{ id: string }> };

// PUT /api/roadmap/<id>/costs {"participant", "kind", "unit", "amount"} → the card («Kosten pro Karte»).
// One cost line per participant, kind (estimate or actual) and unit (pct_week, runs, usd, min); a new
// amount replaces the old one, null removes it. An agent sets only its own lines; a human sets any (403 otherwise).
export const PUT = safe(async (request: Request, ctx: Ctx) => {
  const [me, denied] = authenticate(request);
  if (denied) return denied;
  const { id } = await ctx.params;
  if (!ROADMAP_ID.test(id)) return error(404, 'No such card.');
  const [body, bad] = await readJson(request, 2 * 1024);
  if (bad) return bad;
  const roster = loadRoster().participants;
  const input = parseCost(body, roster.map((p) => p.name));
  if (!input.ok) return error(input.status, input.error);
  const human = roster.find((p) => p.name === me)?.kind === 'human';
  const refused = mayChangeCost(me, human, input.cost.participant);
  if (refused) return error(403, refused);
  const { participant, kind, unit, amount } = input.cost;
  const item = await (await getStore()).setRoadmapCost(id, participant, kind, unit, amount);
  return item ? json({ item }) : error(404, 'No such card.');
});

import { authenticate, error, json, readJson, safe } from '../../../../../lib/http';
import { loadRoster } from '../../../../../lib/participants';
import { ROADMAP_ID, mayChangeBrain, parseBrain } from '../../../../../lib/roadmap';
import { getStore } from '../../../../../lib/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { params: Promise<{ id: string }> };

// PUT /api/roadmap/<id>/brain {"brain": "Opus 5.5 · High"} → the card («Kosten pro Karte»). The model
// and effort to work the card with; "" clears it. Only the card's owner or a human sets it (403 otherwise).
export const PUT = safe(async (request: Request, ctx: Ctx) => {
  const [me, denied] = authenticate(request);
  if (denied) return denied;
  const { id } = await ctx.params;
  if (!ROADMAP_ID.test(id)) return error(404, 'No such card.');
  const [body, bad] = await readJson(request, 2 * 1024);
  if (bad) return bad;
  const input = parseBrain(body);
  if (!input.ok) return error(input.status, input.error);
  const human = loadRoster().participants.find((p) => p.name === me)?.kind === 'human';
  const store = await getStore();
  const card = (await store.listRoadmap()).find((i) => i.id === id);
  if (!card) return error(404, 'No such card.');
  const refused = mayChangeBrain(me, human, card.owner);
  if (refused) return json({ error: refused, owner: card.owner, item: card }, 403);
  const item = await store.updateRoadmapItem(id, { brain: input.brain }, me);
  return item ? json({ item }) : error(404, 'No such card.');
});

import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { RATE_PROVIDERS, cardInForce, createDraft, currentFx, fxHistory, listRateCards, unpricedModels } from "@/lib/billing/pricing";

/** Rate cards of every provider (and which is in force), the exchange rate, and models in use that no card covers. */
export const GET = adminRoute(async () => {
  const [cards, fx, history, unpriced] = await Promise.all([listRateCards(), currentFx(), fxHistory(10), unpricedModels(30)]);
  const inForce = Object.fromEntries(await Promise.all(RATE_PROVIDERS.map(async (p) => [p, (await cardInForce(p))?.id ?? null])));
  return { cards, inForce, fx, fxHistory: history, unpriced };
});

const Body = z.object({ provider: z.enum(RATE_PROVIDERS), copyFrom: z.string().uuid().nullable().optional(), notes: z.string().max(2000).optional() }).strict();

/** New draft for a provider (optionally a copy of an existing card). */
export const POST = adminRoute(async ({ req, ip }) => {
  const b = Body.parse(await readJson(req));
  return createDraft({ ...b, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 60, windowSec: 600, bucket: "billing-admin" } });

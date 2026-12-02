import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { idParam } from "@/lib/billing/admin-schemas";
import { deleteDraft, getRateCard, saveDraft } from "@/lib/billing/pricing";

const Price = z.number().min(0).max(100_000);
const Item = z.object({
  modelPattern: z.string().trim().min(1).max(101), inputPerMtok: Price, outputPerMtok: Price, cacheReadPerMtok: Price, cacheWritePerMtok: Price,
  cacheWrite1hPerMtok: Price, perSearch: Price,
}).strict();
const Body = z.object({ items: z.array(Item).max(200), notes: z.string().max(2000).optional() }).strict();

export const GET = adminRoute(async ({ params }) => getRateCard(idParam(params)));

/** Saves a draft's prices (published cards cannot change). */
export const PUT = adminRoute(async ({ req, ip, params }) => {
  const b = Body.parse(await readJson(req));
  return saveDraft({ id: idParam(params), items: b.items, notes: b.notes, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 120, windowSec: 600, bucket: "billing-admin" } });

export const DELETE = adminRoute(async ({ ip, params }) => {
  await deleteDraft({ id: idParam(params), actorLabel: ADMIN_ACTOR, ip });
  return { ok: true };
}, { rate: { limit: 60, windowSec: 600, bucket: "billing-admin" } });

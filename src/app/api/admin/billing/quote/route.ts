import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { quote } from "@/lib/billing/pricing";

const Count = z.number().int().min(0).max(100_000_000);
const Body = z.object({
  provider: z.string().max(20), model: z.string().trim().min(1).max(100), cardId: z.string().uuid().nullable().optional(),
  usage: z.object({ input: Count, output: Count, cacheRead: Count.optional(), cacheWrite: Count.optional(), cacheWrite1h: Count.optional(), searches: Count.optional() }).strict(),
}).strict();

/** Calculator: what a call would cost and how many credits it would take, with the card in force (or a draft). */
export const POST = adminRoute(async ({ req }) => {
  const b = Body.parse(await readJson(req));
  return quote({ provider: b.provider, model: b.model, usage: b.usage, cardId: b.cardId ?? null });
});

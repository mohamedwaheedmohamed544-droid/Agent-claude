import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_HEAVY } from "@/lib/admin-panel/skills-api";
import { importSkillBundle } from "@/lib/skills/factory/import";

export const maxDuration = 300;

const Body = z.object({
  filename: z.string().min(1).max(200), base64: z.string().min(1), allowSimilar: z.boolean().optional(),
  /** Recorded as the licence of skills that carry none, e.g. "Rights confirmed by the platform owner". */
  license: z.string().trim().min(3).max(200).optional(), reason: Reason,
}).strict();

/** Bulk import: a .zip with one folder per skill (≈3 MB through the API). Every skill becomes a draft or is reported. */
export const POST = adminRoute(async ({ req, ip }) => {
  const b = Body.parse(await readJson(req, 4_400_000));
  return importSkillBundle({ scope: null, filename: b.filename, data: Buffer.from(b.base64, "base64"), allowSimilar: b.allowSimilar, license: b.license ?? null }, ownerActor(ip, b.reason));
}, { rate: SKILLS_HEAVY });

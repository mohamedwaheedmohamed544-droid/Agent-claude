import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { addSource, listSources } from "@/lib/skills/factory/acquire";

export const GET = adminRoute(async () => ({ sources: await listSources() }), { rate: SKILLS_READ });

/** Approves an external source (https URL prefix). */
export const POST = adminRoute(async ({ req, ip }) => {
  const b = z.object({ label: z.string().trim().min(1).max(120), urlPrefix: z.string().max(400), license: z.string().max(200).nullable().optional(), reason: Reason }).strict().parse(await readJson(req));
  return addSource(b, ownerActor(ip, b.reason));
}, { rate: SKILLS_WRITE });

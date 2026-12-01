import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { createDomain, listDomains } from "@/lib/skills/library";

export const GET = adminRoute(async () => ({ domains: await listDomains() }), { rate: SKILLS_READ });

const Create = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{1,59}$/), name: z.string().trim().min(1).max(120), nameAr: z.string().trim().min(1).max(120),
  description: z.string().max(1000).optional(), parentKey: z.string().max(60).nullable().optional(), sort: z.number().int().min(0).max(10_000).optional(), reason: Reason,
}).strict();

export const POST = adminRoute(async ({ req, ip }) => {
  const b = Create.parse(await readJson(req));
  return { id: await createDomain(b, ownerActor(ip, b.reason)) };
}, { rate: SKILLS_WRITE });

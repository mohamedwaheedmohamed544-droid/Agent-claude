import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { deleteDomain, updateDomain } from "@/lib/skills/library";

const Key = z.string().regex(/^[a-z][a-z0-9_]{1,59}$/);
const Patch = z.object({
  name: z.string().trim().min(1).max(120).optional(), nameAr: z.string().trim().min(1).max(120).optional(), description: z.string().max(1000).optional(),
  sort: z.number().int().min(0).max(10_000).optional(), enabled: z.boolean().optional(), parentKey: z.string().max(60).nullable().optional(), reason: Reason,
}).strict();

export const PATCH = adminRoute(async ({ req, ip, params }) => {
  const { reason, ...patch } = Patch.parse(await readJson(req));
  await updateDomain(Key.parse(params.key), patch, ownerActor(ip, reason));
  return { ok: true };
}, { rate: SKILLS_WRITE });

export const DELETE = adminRoute(async ({ req, ip, params }) => {
  const b = z.object({ reason: Reason }).strict().parse(await readJson(req));
  await deleteDomain(Key.parse(params.key), ownerActor(ip, b.reason));
  return { ok: true };
}, { rate: SKILLS_WRITE });

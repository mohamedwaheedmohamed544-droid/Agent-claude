import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { listRules, removeRule } from "@/lib/skills/governance";

export const GET = adminRoute(async () => ({ rules: await listRules() }));

export const DELETE = adminRoute(async ({ req, ip, params }) => {
  const b = z.object({ reason: Reason }).strict().parse(await readJson(req));
  await removeRule(z.string().uuid().parse(params.id), ownerActor(ip, b.reason));
  return { ok: true };
}, { rate: SKILLS_WRITE });

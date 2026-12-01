import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { listRules, removeRule } from "@/lib/skills/governance";

/** All access rules (the `:id` segment is ignored for GET; the UI uses `rules/all`). */
export const GET = adminRoute(async () => ({ rules: await listRules() }), { rate: SKILLS_READ });

export const DELETE = adminRoute(async ({ req, ip, params }) => {
  const b = z.object({ reason: Reason }).strict().parse(await readJson(req));
  await removeRule(z.string().uuid().parse(params.id), ownerActor(ip, b.reason));
  return { ok: true };
}, { rate: SKILLS_WRITE });

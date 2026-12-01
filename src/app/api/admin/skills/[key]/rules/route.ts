import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SkillKey, SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { addRule, listRules } from "@/lib/skills/governance";

export const GET = adminRoute(async ({ params }) => ({ rules: await listRules(SkillKey.parse(params.key)) }), { rate: SKILLS_READ });

const Add = z.object({
  workspaceId: z.string().uuid().nullable().optional(), targetKind: z.enum(["workspace", "agent", "department"]),
  targetKey: z.string().regex(/^[a-z0-9_-]{1,60}$/).nullable().optional(), effect: z.enum(["allow", "deny", "require"]), reason: Reason,
}).strict();

/** Assignments: allow (limit to), deny (block for) or require (always offer to) a workspace, agent or department. */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const b = Add.parse(await readJson(req));
  return { id: await addRule({ skillKey: SkillKey.parse(params.key), workspaceId: b.workspaceId ?? null, targetKind: b.targetKind, targetKey: b.targetKey ?? null, effect: b.effect }, ownerActor(ip, b.reason)) };
}, { rate: SKILLS_WRITE });

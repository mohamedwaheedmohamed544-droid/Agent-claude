import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SkillKey, SKILLS_HEAVY } from "@/lib/admin-panel/skills-api";
import { activate, approve, deprecate, reject, restore, rollback, submitForReview } from "@/lib/skills/governance";
import { setSkillAvailability, setSkillEnabled } from "@/lib/skills/library";

export const maxDuration = 300;

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("submit"), version: z.number().int().min(1), reason: Reason }),
  z.object({ action: z.literal("approve"), version: z.number().int().min(1), acknowledgeFindings: z.boolean().optional(), reason: Reason }),
  z.object({ action: z.literal("reject"), version: z.number().int().min(1), reason: Reason }),
  z.object({ action: z.literal("activate"), version: z.number().int().min(1), reason: Reason }),
  z.object({ action: z.literal("rollback"), version: z.number().int().min(1), reason: Reason }),
  z.object({ action: z.literal("deprecate"), reason: Reason }),
  z.object({ action: z.literal("restore"), reason: Reason }),
  z.object({ action: z.literal("enable"), reason: Reason }),
  z.object({ action: z.literal("disable"), reason: Reason }),
  z.object({ action: z.literal("make_available"), reason: Reason }),
  z.object({ action: z.literal("restrict"), reason: Reason }),
]);

/**
 * Lifecycle transitions: DRAFT → (validation, tests) → REVIEW → APPROVED → ACTIVE, rejection, rollback to an earlier
 * version, deprecation/restore, and the kill switch. Each transition is checked server-side and recorded.
 */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const key = SkillKey.parse(params.key);
  const b = Body.parse(await readJson(req));
  const actor = ownerActor(ip, b.reason);
  switch (b.action) {
    case "submit": return submitForReview(null, key, b.version, actor);
    case "approve": return approve(null, key, b.version, actor, { acknowledgeFindings: b.acknowledgeFindings });
    case "reject": return reject(null, key, b.version, actor);
    case "activate": return activate(null, key, b.version, actor);
    case "rollback": return rollback(null, key, b.version, actor);
    case "deprecate": return deprecate(null, key, actor);
    case "restore": return restore(null, key, actor);
    case "enable": case "disable": await setSkillEnabled({ scope: null, key, enabled: b.action === "enable" }, actor); return { enabled: b.action === "enable" };
    case "make_available": case "restrict": await setSkillAvailability({ scope: null, key, availability: b.action === "make_available" ? "all" : "restricted" }, actor); return { availability: b.action === "make_available" ? "all" : "restricted" };
  }
}, { rate: SKILLS_HEAVY });

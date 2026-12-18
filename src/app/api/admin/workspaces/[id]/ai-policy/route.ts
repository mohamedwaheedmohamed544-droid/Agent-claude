import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { Reason } from "@/lib/billing/admin-schemas";
import { AiPolicyPatch, getWorkspaceAiPolicy, updateWorkspaceAiPolicy } from "@/lib/platform/ai-policy";

export const dynamic = "force-dynamic";
const Params = z.object({ id: z.string().uuid() });

/** A workspace's AI policy: approved providers, classification ceilings, routing (including a traffic split's weights). */
export const GET = adminRoute(async ({ params }) => getWorkspaceAiPolicy(Params.parse(params).id));

const Body = AiPolicyPatch.extend({ reason: Reason });

/** Changes a workspace's AI policy. Every field merges onto the current value; only the fields sent are touched. */
export const PATCH = adminRoute(async ({ req, params, ip }) => {
  const { id } = Params.parse(params);
  const { reason, ...patch } = Body.parse(await readJson(req));
  return updateWorkspaceAiPolicy({ workspaceId: id, patch, reason, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 30, windowSec: 600, bucket: "admin-ai-policy" } });

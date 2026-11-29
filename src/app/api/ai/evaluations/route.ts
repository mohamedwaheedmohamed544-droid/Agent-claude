import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { audit } from "@/lib/audit";
import { evalTargets, evaluationSummary, runEvaluation } from "@/lib/ai/evaluation";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Evaluation results per provider/model (last 30 days) and recent runs. */
export const GET = workspaceRoute(async ({ workspaceId }) => evaluationSummary(workspaceId), { minRole: "admin" });

const Body = z.object({
  tier: z.enum(["fast", "standard", "advanced"]).default("standard"),
  targets: z.array(z.object({ provider: z.enum(["anthropic", "openai", "google"]), model: z.string().trim().min(1).max(100).regex(/^[a-z0-9][a-z0-9.\-]*$/i) })).max(6).optional(),
}).strict();

/**
 * Runs the synthetic evaluation dataset against approved providers (fallback disabled). Costs real tokens on the
 * configured accounts, so it is admin-only, rate-limited, budget-checked per call and audited.
 */
export const POST = workspaceRoute(async ({ req, workspaceId, user, ip }) => {
  const body = Body.parse(await readJson(req));
  const targets = await evalTargets(workspaceId, body.tier, body.targets);
  await audit({ workspaceId, userId: user.id, actorType: "user", action: "model_eval.started", metadata: { targets }, ip });
  const runId = await runEvaluation(workspaceId, user.id, targets);
  return { runId, ...(await evaluationSummary(workspaceId)) };
}, { minRole: "admin", rate: { limit: 3, windowSec: 600, bucket: "model-eval" } });

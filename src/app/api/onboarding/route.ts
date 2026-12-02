import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { getOnboardingState, previewImpact, saveQuickAnswers } from "@/lib/onboarding/store";
import { customerBlueprint } from "@/lib/agents/customer-view";

export const dynamic = "force-dynamic";

/** Onboarding state: answers, derived operating profile, latest blueprint and (for admins) its impact. */
export const GET = workspaceRoute(async ({ workspaceId, role }) => {
  const state = await getOnboardingState(workspaceId, role);
  const impact = state.canManage && state.blueprint && ["proposed", "failed"].includes(state.blueprint.status)
    ? await previewImpact(workspaceId, state.blueprint.blueprint) : null;
  return { ...state, blueprint: customerBlueprint(state.blueprint), impact }; // skills are backend-only
});

const Save = z.object({ data: z.unknown() });

/** Saves the short company form and prepares a new workforce proposal. */
export const PUT = workspaceRoute(async ({ req, workspaceId, user, role, ip }) => {
  const b = Save.parse(await readJson(req, 16_000));
  return { blueprint: customerBlueprint(await saveQuickAnswers({ workspaceId, userId: user.id, role, data: b.data, ip })) };
}, { minRole: "admin", rate: { limit: 30, windowSec: 60, bucket: "onboarding" } });

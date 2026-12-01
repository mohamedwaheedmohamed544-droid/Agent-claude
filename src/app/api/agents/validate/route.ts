import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { validateAgentConfig } from "@/lib/agents/registry";
import { customerValidation, serverSkillsFor, withServerSkills } from "@/lib/agents/customer-view";

const Body = z.object({ config: z.unknown(), slug: z.string().max(80).nullish(), templateKey: z.string().max(80).nullish(), draftToken: z.string().max(4000).nullish() });

/**
 * Live builder validation: schema errors, unknown tools, missing dependencies, relationship cycles. Validates with the
 * skills the server would actually save (the customer's `skills` field is ignored) and reports no skill details.
 */
export const POST = workspaceRoute(async ({ req, workspaceId }) => {
  const b = Body.parse(await readJson(req, 200_000));
  const config = withServerSkills(b.config, await serverSkillsFor(workspaceId, b));
  return customerValidation((await validateAgentConfig(workspaceId, config, b.slug ?? null)).validation);
}, { minRole: "member", rate: { limit: 240, windowSec: 60, bucket: "agent-validate" } });

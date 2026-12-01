import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { getSkillSettings, updateSkillSettings } from "@/lib/skills/settings";
import { discoveryEnabled } from "@/lib/skills/discovery";
import { query } from "@/lib/db";

/** Configuration: billing workspace for generation/tests, discovery switch and thresholds; plus workspaces to choose from. */
export const GET = adminRoute(async ({ req }) => {
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().slice(0, 100);
  const workspaces = await query<{ id: string; name: string; createdAt: string }>(
    `SELECT id, name, created_at AS "createdAt" FROM workspaces WHERE ($1 = '' OR name ILIKE '%' || $1 || '%') ORDER BY created_at LIMIT 50`, [q]);
  return { settings: await getSkillSettings(), platformSwitch: discoveryEnabled(), envBillingWorkspace: Boolean(process.env.NEXUS_PLATFORM_WORKSPACE_ID), workspaces };
}, { rate: SKILLS_READ });

const Put = z.object({
  billingWorkspaceId: z.string().uuid().nullable().optional(), discoveryEnabled: z.boolean().optional(),
  autoSelect: z.number().min(0.3).max(0.95).optional(), suggest: z.number().min(0.1).max(0.9).optional(), maxIndex: z.number().int().min(0).max(12).optional(), reason: Reason,
}).strict();

export const PUT = adminRoute(async ({ req, ip }) => {
  const { reason, ...patch } = Put.parse(await readJson(req));
  return { settings: await updateSkillSettings(patch, ownerActor(ip, reason)) };
}, { rate: SKILLS_WRITE });

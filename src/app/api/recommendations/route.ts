import { workspaceRoute } from "@/lib/api";
import { query, queryOne } from "@/lib/db";
import { WORKFLOW_TEMPLATES } from "@/lib/workflows/templates";
import { coveredTemplates, recommend } from "@/lib/recommendations";

export const dynamic = "force-dynamic";

export const GET = workspaceRoute(async ({ workspaceId }) => {
  const [profile, agents] = await Promise.all([
    queryOne<{ help: unknown; industry: unknown }>(
      "SELECT answers->'help' AS help, answers->>'industry' AS industry FROM company_profiles WHERE workspace_id=$1", [workspaceId]),
    query<{ slug: string; template_key: string | null; skills: string[] }>(
      `SELECT a.slug, a.template_key,
              ARRAY(SELECT s.skill_key FROM agent_skills s WHERE s.agent_id=a.id) AS skills
       FROM agents a WHERE a.workspace_id=$1 AND a.deleted_at IS NULL AND a.lifecycle='active' AND NOT a.is_orchestrator`, [workspaceId]),
  ]);
  const available = agents.flatMap(a => a.template_key ? [a.slug, a.template_key] : [a.slug]);
  const skills = agents.flatMap(a => a.skills);
  const covered = coveredTemplates(WORKFLOW_TEMPLATES, skills);
  return Response.json({ workspaceId, ...recommend(profile?.help, profile?.industry, available, covered, skills) },
    { headers: { "Cache-Control": "private, no-store" } });
});

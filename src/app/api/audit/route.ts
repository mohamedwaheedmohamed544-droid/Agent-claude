import { hiddenToolNames } from "@/lib/tools/registry";
import { workspaceRoute } from "@/lib/api";
import { query } from "@/lib/db";

export const GET = workspaceRoute(async ({ req, workspaceId }) => {
  const sp = new URL(req.url).searchParams;
  const action = sp.get("action");
  const actorType = sp.get("actorType");
  const before = sp.get("before");
  const limit = Math.min(Number(sp.get("limit") ?? 100) || 100, 500);
  const rows = await query(
    `SELECT l.id::text, l.actor_type AS "actorType", l.actor, l.action, l.target_type AS "targetType", l.target_id AS "targetId",
            l.metadata, l.created_at AS "createdAt", u.name AS "userName", u.email AS "userEmail"
       FROM audit_logs l LEFT JOIN users u ON u.id=l.user_id
      WHERE l.workspace_id=$1 AND ($2::text IS NULL OR l.action LIKE $2 || '%') AND ($3::text IS NULL OR l.actor_type=$3)
        AND ($4::bigint IS NULL OR l.id < $4)
        AND NOT coalesce(l.target_type = 'tool' AND l.target_id = ANY($6), false)
        AND NOT coalesce(l.target_type = 'skill' OR l.action LIKE 'skill.%', false)
      ORDER BY l.id DESC LIMIT $5`,
    [workspaceId, action, actorType, before && /^\d+$/.test(before) ? before : null, limit, hiddenToolNames()],
  );
  // Skills are backend-only: skill events are excluded above and skill field names are dropped from change lists.
  for (const r of rows as Array<{ metadata: { fields?: unknown } | null }>) {
    if (r.metadata && Array.isArray(r.metadata.fields)) r.metadata = { ...r.metadata, fields: r.metadata.fields.filter((f) => f !== "skills") };
  }
  return { logs: rows, nextBefore: rows.length === limit ? (rows.at(-1) as { id: string }).id : null };
}, { minRole: "admin" });

import { getMembership } from "../auth/session";
import { query } from "../db";
import { taskTools } from "./tasks";

export function workspaceTaskTools(verifiedGrant: Parameters<typeof taskTools>[0]["verifiedGrant"]) {
  return taskTools({
    verifiedGrant,
    member: async (user, workspace) => Boolean(await getMembership(user, workspace)),
    read: (workspace, id) => query<{ id: string; status: string }>(
      `SELECT id, status FROM tasks
       WHERE workspace_id = $1 AND ($2::uuid IS NULL OR id = $2::uuid)
       ORDER BY updated_at DESC, id DESC LIMIT 10`, [workspace, id ?? null]),
  });
}

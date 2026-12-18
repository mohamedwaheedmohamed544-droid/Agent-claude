// Server-only tools behind workspace membership and an explicit OAuth grant.
export type Grant = {
  userId: string; workspaceId: string; clientId: string; scopes: string[];
  expiresAtMs: number; revoked: boolean;
};
type Dependencies = {
  // The transport must revalidate issuer, audience, client binding and revocation on every call.
  verifiedGrant: () => Promise<Grant | null>;
  member: (userId: string, workspaceId: string) => Promise<boolean>;
  read: (workspaceId: string, taskId?: string) => Promise<{ id: string; status: string }[]>;
};
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const tools = [
  { name: "nexus_recent_tasks", description: "List IDs and status of the ten most recently updated tasks in the connected workspace.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations },
  { name: "nexus_task_status", description: "Check one task by its Nexus task ID.",
    inputSchema: { type: "object", properties: { taskId: { type: "string", format: "uuid" } }, required: ["taskId"], additionalProperties: false }, annotations },
];
const denied = () => ({ isError: true, content: [{ type: "text", text: "Task information unavailable." }] });

export function taskTools(deps: Dependencies) {
  async function authorize() {
    const grant = await deps.verifiedGrant();
    if (!grant || grant.revoked !== false || !Number.isFinite(grant.expiresAtMs) ||
        grant.expiresAtMs <= Date.now() || !grant.clientId.trim() ||
        !uuid.test(grant.userId) || !uuid.test(grant.workspaceId) ||
        !Array.isArray(grant.scopes) || !grant.scopes.includes("tasks:read") ||
        !(await deps.member(grant.userId, grant.workspaceId))) return null;
    return grant.workspaceId;
  }
  return {
    async list() {
      try { return { tools: await authorize() ? tools : [] }; }
      catch { return { tools: [] }; }
    },
    async call(name: string, args: unknown = {}) {
      try {
        if (!args || typeof args !== "object" || Array.isArray(args)) return denied();
        const keys = Object.keys(args);
        let id: string | undefined;
        if (name === "nexus_task_status") {
          const value = (args as Record<string, unknown>).taskId;
          if (keys.length !== 1 || keys[0] !== "taskId" || typeof value !== "string" || !uuid.test(value)) return denied();
          id = value.toLowerCase();
        } else if (name !== "nexus_recent_tasks" || keys.length) return denied();
        const workspace = await authorize();
        if (!workspace) return denied();
        const rows = await deps.read(workspace, id);
        if (id && (rows.length !== 1 || rows[0].id !== id)) return denied();
        if (rows.some(row => !uuid.test(row.id) || !["draft","planned","running","waiting_approval","paused","completed","failed","cancelled"].includes(row.status))) return denied();
        const data = rows.slice(0, 10).map(({ id, status }) => ({ id, status }));
        return { isError: false, content: [{ type: "text", text: JSON.stringify(data) }] };
      } catch { return denied(); }
    },
  };
}

import { rateLimit } from "../security/rate-limit";
import { query, queryOne, transaction } from "../db";
import { assertAccountActive } from "../platform/accounts";
import { getMembership } from "../auth/session";
import { workspaceTaskTools } from "./store";
import { extraTools } from "./actions";
import { resourceServer } from "./http";
import { digest, settings } from "./oauth";
import type { Grant } from "./tasks";

async function save(g: Grant, input: { requestId: string; brief: string }) {
  await assertAccountActive(g.workspaceId);
  await rateLimit("mcp-draft:" + g.userId, 30, 3600);
  return transaction(async c => {
    const args = [g.workspaceId, g.userId, g.clientId, input.requestId.toLowerCase()];
    await query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(args)], c);
    const membership = await getMembership(g.userId, g.workspaceId, c);
    if (!membership || membership.role === "viewer") return null;
    const existing = await queryOne<{ task_id: string; objective: string }>(
      `SELECT d.task_id,t.objective FROM assistant_drafts d JOIN tasks t ON t.id=d.task_id AND t.workspace_id=d.workspace_id
       WHERE d.workspace_id=$1 AND d.user_id=$2 AND d.client_id=$3 AND d.request_id=$4`, args, c);
    if (existing) return existing.objective === input.brief ? existing.task_id : null;
    const chat = await queryOne<{id:string}>(
      "INSERT INTO conversations(workspace_id,user_id,title) VALUES($1,$2,'Assistant draft') RETURNING id", args.slice(0,2), c);
    const task = await queryOne<{id:string}>(
      "INSERT INTO tasks(workspace_id,created_by,conversation_id,title,objective,status) VALUES($1,$2,$3,left($4::text,100),$4,'draft') RETURNING id",
      [g.workspaceId,g.userId,chat!.id,input.brief], c);
    await query("INSERT INTO assistant_drafts(workspace_id,user_id,client_id,request_id,task_id) VALUES($1,$2,$3,$4,$5)", [...args, task!.id], c);
    return task!.id;
  });
}

export async function serve(req: Request) {
  const cfg = settings();
  if (!cfg) return new Response(null, { status: 404 });
  const { origin, clients } = cfg;
  return resourceServer({
    origin, issuer: origin, clients: clients.map(c => c.id),
    introspect: token => queryOne(
      `SELECT true AS active,user_id AS sub,workspace_id,client_id,scope,resource AS aud,$2::text AS iss,
              floor(extract(epoch FROM expires_at))::int AS exp
       FROM assistant_grants WHERE token_hash=$1 AND expires_at>now() AND resource=$3`,
      [digest(token), origin, cfg.resource]),
    tools: getGrant => {
      const base = workspaceTaskTools(getGrant);
      const extras = async () => {
        const g = await getGrant();
        if (!g || g.expiresAtMs <= Date.now()) return null;
        await assertAccountActive(g.workspaceId);
        const membership = await getMembership(g.userId,g.workspaceId);
        if (!membership) return null;
        return extraTools({ ...g, scopes: g.scopes.filter(s => s !== "tasks:draft" || membership.role !== "viewer") }, {
          draft: save,
          result: async (grant, id) => {
            const row = await queryOne<{ output: string | null }>(
              "SELECT left(coalesce(result,summary),8000) AS output FROM tasks WHERE workspace_id=$1 AND id=$2 AND status='completed'",
              [grant.workspaceId,id]);
            if (!row) return null;
            const docs = await query<{ id: string }>(
              "SELECT id FROM generated_artifacts WHERE workspace_id=$1 AND task_id=$2 ORDER BY created_at DESC LIMIT 20", [grant.workspaceId,id]);
            return { untrustedText: row.output, files: docs.map(d => origin + "/api/artifacts/" + d.id) };
          },
        });
      };
      return {
        async list() {
          const read = await base.list();
          const extra = read.tools.length ? await extras() : null;
          return { tools: [...read.tools, ...(extra?.tools ?? [])] };
        },
        async call(name: string, args: unknown) {
          if (name !== "nexus_task_result" && name !== "nexus_create_draft") return base.call(name, args);
          const data = await (await extras())?.run(name,args);
          return { isError: !data, content: [{ type: "text", text: data ? JSON.stringify(data) : "Unavailable" }] };
        },
      };
    },
  })(req);
}

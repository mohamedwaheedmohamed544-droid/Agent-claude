/**
 * Workspace data lifecycle (Product Master V1.1 §5, §10): export completeness and secret exclusion, owner-only
 * scheduled deletion with a grace period that stops work, cancellation, purge (cascade + request logs), and retention.
 */
import { describe, expect, it } from "vitest";
import { chat } from "@/lib/ai/llm";
import { getMembership, listMemberships } from "@/lib/auth/session";
import { query, queryOne } from "@/lib/db";
import {
  applyRetention, cancelDeletion, EXPORTED, exportWorkspace, NOT_EXPORTED, purgeDueWorkspaces, scheduleDeletion,
} from "@/lib/data-lifecycle";
import { addOrgMember, attachWorkspace, createOrganization } from "@/lib/organizations";
import { getWorkspaceSettings, WorkspaceSettingsSchema } from "@/lib/settings";
import { addMember, makeUser } from "./helpers";

async function collect(workspaceId: string, userId: string) {
  const lines: Array<{ type: string; table?: string; data?: Record<string, unknown>; counts?: Record<string, number> }> = [];
  let raw = "";
  for await (const line of exportWorkspace(workspaceId, userId)) { raw += line; lines.push(JSON.parse(line)); }
  return { lines, raw };
}
const wsName = async (id: string) => (await queryOne<{ name: string }>("SELECT name FROM workspaces WHERE id=$1", [id]))!.name;
const ask = (workspaceId: string) => chat({ system: "s", messages: [{ role: "user", content: "hi" }], ctx: { workspaceId, purpose: "test" } });

describe("Workspace export", () => {
  it("classifies every workspace-scoped table as exported or deliberately excluded", async () => {
    const tables = await query<{ table_name: string }>(
      "SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema='public' AND column_name='workspace_id' ORDER BY 1");
    const unclassified = tables.map((t) => t.table_name).filter((t) => !(t in EXPORTED) && !(t in NOT_EXPORTED));
    expect(unclassified).toEqual([]);
  });

  it("exports the workspace's data with file contents, members and counts, and never its secrets", async () => {
    const u = await makeUser("Exporter");
    const other = await makeUser("Other Tenant");
    await query("INSERT INTO knowledge_files(workspace_id, filename, mime_type, size_bytes, sha256, content, status) VALUES ($1,'notes.txt','text/plain',11,'x',$2,'ready')",
      [u.workspaceId, Buffer.from("hello world")]);
    await query("INSERT INTO knowledge_files(workspace_id, filename, mime_type, size_bytes, sha256, content, status) VALUES ($1,'other.txt','text/plain',5,'y',$2,'ready')",
      [other.workspaceId, Buffer.from("OTHER-TENANT-DATA")]);
    await query("INSERT INTO integrations(workspace_id, provider, status, encrypted_tokens, kind) VALUES ($1,'hubspot','connected','SECRET-CIPHERTEXT-123','api_key')", [u.workspaceId]);
    await query("INSERT INTO workspace_invitations(workspace_id, email, role, token_hash, invited_by, expires_at) VALUES ($1,'x@example.com','member','SECRET-TOKEN-HASH',$2, now() + interval '1 day')",
      [u.workspaceId, u.userId]);

    const { lines, raw } = await collect(u.workspaceId, u.userId);
    expect(lines[0]).toMatchObject({ type: "meta", format: "nexus-workspace-export/1" });
    expect(lines.at(-1)!.type).toBe("end");
    const file = lines.find((l) => l.table === "knowledge_files")!.data!;
    expect(Buffer.from(String(file.content_base64), "base64").toString()).toBe("hello world");
    expect(lines.find((l) => l.table === "members")!.data).toMatchObject({ email: u.email, role: "owner" });
    expect(lines.find((l) => l.table === "integrations")!.data).toMatchObject({ provider: "hubspot" });
    for (const secret of ["SECRET-CIPHERTEXT-123", "SECRET-TOKEN-HASH", "password_hash", "OTHER-TENANT-DATA", Buffer.from("OTHER-TENANT-DATA").toString("base64")]) {
      expect(raw).not.toContain(secret);
    }
    expect(lines.at(-1)!.counts).toMatchObject({ knowledge_files: 1, integrations: 1, members: 1 });
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='workspace.exported'", [u.workspaceId])).not.toBeNull();
  });
});

describe("Workspace deletion", () => {
  it("only the direct owner can schedule deletion, and only with the exact name", async () => {
    const owner = await makeUser("Owner");
    const admin = await makeUser("Admin");
    await addMember(owner.workspaceId, admin.userId, "admin");
    await expect(scheduleDeletion(owner.workspaceId, admin.userId, await wsName(owner.workspaceId))).rejects.toMatchObject({ status: 403 });
    // An organization admin has workspace admin access but still cannot delete it.
    const orgAdmin = await makeUser("Org Admin");
    const { id: orgId } = await createOrganization(owner.userId, "Del Org");
    await addOrgMember(orgId, owner.userId, orgAdmin.email, "admin");
    await attachWorkspace(orgId, owner.userId, owner.workspaceId);
    expect(await getMembership(orgAdmin.userId, owner.workspaceId)).toMatchObject({ role: "admin" });
    await expect(scheduleDeletion(owner.workspaceId, orgAdmin.userId, await wsName(owner.workspaceId))).rejects.toMatchObject({ status: 403 });
    await expect(scheduleDeletion(owner.workspaceId, owner.userId, "wrong name")).rejects.toMatchObject({ status: 400 });
  });

  it("stops work during the grace period and restores the previous state when cancelled", async () => {
    const u = await makeUser("Canceller");
    const r = await scheduleDeletion(u.workspaceId, u.userId, await wsName(u.workspaceId));
    const days = (new Date(r.scheduledFor).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect((await getWorkspaceSettings(u.workspaceId)).emergencyStop).toBe(true);
    await expect(ask(u.workspaceId)).rejects.toMatchObject({ code: "emergency_stop" });
    expect(await cancelDeletion(u.workspaceId, u.userId)).toEqual({ cancelled: true });
    expect((await getWorkspaceSettings(u.workspaceId)).emergencyStop).toBe(false);
    await expect(ask(u.workspaceId)).resolves.toBeTruthy();

    // A stop that was already engaged stays engaged after cancelling.
    await query("UPDATE workspaces SET settings = jsonb_set(settings, '{emergencyStop}', 'true') WHERE id=$1", [u.workspaceId]);
    await scheduleDeletion(u.workspaceId, u.userId, await wsName(u.workspaceId));
    await cancelDeletion(u.workspaceId, u.userId);
    expect((await getWorkspaceSettings(u.workspaceId)).emergencyStop).toBe(true);
  });

  it("purges the workspace after the grace period: all its data and request logs, nothing else", async () => {
    const u = await makeUser("Leaver");
    const keep = await makeUser("Keeper");
    await query("INSERT INTO knowledge_files(workspace_id, filename, mime_type, size_bytes, sha256, content, status) VALUES ($1,'a.txt','text/plain',1,'z',$2,'ready')", [u.workspaceId, Buffer.from("a")]);
    await query("INSERT INTO api_request_logs(workspace_id, method, route, status, duration_ms) VALUES ($1,'GET','/x',200,1)", [u.workspaceId]);
    await query("INSERT INTO usage_records(workspace_id, model, purpose) VALUES ($1,'m','t')", [keep.workspaceId]);
    await scheduleDeletion(u.workspaceId, u.userId, await wsName(u.workspaceId));
    expect(await purgeDueWorkspaces()).not.toContain(u.workspaceId); // grace period not over
    await query("UPDATE workspaces SET deletion_scheduled_for = now() - interval '1 minute' WHERE id=$1", [u.workspaceId]);
    expect(await purgeDueWorkspaces()).toContain(u.workspaceId);

    expect(await queryOne("SELECT 1 FROM workspaces WHERE id=$1", [u.workspaceId])).toBeNull();
    expect(await queryOne("SELECT 1 FROM knowledge_files WHERE workspace_id=$1", [u.workspaceId])).toBeNull();
    expect(await queryOne("SELECT 1 FROM api_request_logs WHERE workspace_id=$1", [u.workspaceId])).toBeNull();
    expect(await queryOne("SELECT 1 FROM usage_records WHERE workspace_id=$1", [keep.workspaceId])).not.toBeNull();
    const rec = await queryOne<{ workspace_id: string | null; metadata: Record<string, unknown> }>(
      "SELECT workspace_id, metadata FROM audit_logs WHERE action='workspace.deleted' AND target_id=$1", [u.workspaceId]);
    expect(rec).toMatchObject({ workspace_id: null });
    // The account keeps working: its owner gets a new empty workspace.
    const ms = await listMemberships(u.userId);
    expect(ms).toHaveLength(1);
    expect(ms[0]).toMatchObject({ workspaceName: "My workspace", role: "owner" });
  });
});

describe("Retention", () => {
  it("validates minimums (30 days; 365 for the audit log)", () => {
    expect(WorkspaceSettingsSchema.safeParse({ retention: { conversationsDays: 7 } }).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse({ retention: { auditDays: 90 } }).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse({ retention: { conversationsDays: 30, tasksDays: 90, auditDays: 365 } }).success).toBe(true);
  });

  it("purges only finished tasks older than the limit, never running work", async () => {
    const u = await makeUser("Retainer");
    await query("UPDATE workspaces SET settings = COALESCE(settings,'{}'::jsonb) || $2::jsonb WHERE id=$1", [u.workspaceId, JSON.stringify({ retention: { conversationsDays: 0, tasksDays: 30, auditDays: 0 } })]);
    const mk = async (status: string, ageDays: number) => (await queryOne<{ id: string }>(
      `INSERT INTO tasks(workspace_id, created_by, title, objective, status, mode, completed_at, updated_at, created_at)
       VALUES ($1,$2,'t','o',$3,'single', now() - make_interval(days => $4), now() - make_interval(days => $4), now() - make_interval(days => $4)) RETURNING id`,
      [u.workspaceId, u.userId, status, ageDays]))!.id;
    const oldDone = await mk("completed", 40);
    const oldRunning = await mk("running", 40);
    const recentDone = await mk("completed", 5);
    await applyRetention();
    const left = (await query<{ id: string }>("SELECT id FROM tasks WHERE workspace_id=$1", [u.workspaceId])).map((r) => r.id);
    expect(left).not.toContain(oldDone);
    expect(left).toEqual(expect.arrayContaining([oldRunning, recentDone]));
  });
});

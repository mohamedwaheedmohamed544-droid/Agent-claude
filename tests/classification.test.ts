import { describe, it, expect } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ingestUpload } from "@/lib/knowledge/ingest";
import { classifyFile } from "@/lib/knowledge/store";
import { executeTool } from "@/lib/tools/executor";
import { runTask } from "@/lib/orchestrator/engine";
import { updateAgent, getAgentRecord } from "@/lib/agents/registry";
import { createWorkflow, runWorkflow } from "@/lib/workflows/store";
import { maxLevel, permits } from "@/lib/security/classification";
import { makeUser } from "./helpers";

async function upload(workspaceId: string, userId: string, name: string, text: string, classification: string) {
  return (await ingestUpload({ workspaceId, userId, filename: name, bytes: Buffer.from(text.repeat(5)), classification })).file;
}
const out = (o: unknown) => (o as { output: unknown }).output;
const errOf = (o: unknown) => (o as { error: string }).error;
const ctxFor = (workspaceId: string, userId: string) => ({ workspaceId, userId, taskId: null, stepId: null, agentSlug: "research", conversationId: null });

describe("classification helpers", () => {
  it("orders levels and inherits the highest", () => {
    expect(maxLevel("internal", "confidential", undefined)).toBe("confidential");
    expect(maxLevel()).toBe("internal");
    expect(permits("confidential", "restricted")).toBe(false);
    expect(permits(undefined, "confidential")).toBe(true); // default clearance
    expect(permits(undefined, "restricted")).toBe(false);
  });
});

describe("agents only see data within their clearance", () => {
  it("search, listings and reads are filtered or blocked by clearance; blocks are audited", async () => {
    const u = await makeUser("Class Tools");
    const conf = await upload(u.workspaceId, u.userId, "deal.txt", "Zanzibarcorp acquisition terms are confidential. ", "confidential");
    const restricted = await upload(u.workspaceId, u.userId, "ids.txt", "Zanzibarcorp founder national ID list. ", "restricted");
    await upload(u.workspaceId, u.userId, "brochure.txt", "Zanzibarcorp public brochure text. ", "internal");
    const ctx = ctxFor(u.workspaceId, u.userId);

    const asInternal = await executeTool("knowledge_search", { query: "Zanzibarcorp" }, ctx, ["knowledge_search"], { dataClearance: "internal" });
    const files = (out(asInternal) as { hits: Array<{ file: string; classification: string }> }).hits.map((h) => h.file);
    expect(files).toContain("brochure.txt");
    expect(files).not.toContain("deal.txt");
    expect(files).not.toContain("ids.txt");

    const asDefault = await executeTool("knowledge_search", { query: "Zanzibarcorp" }, ctx, ["knowledge_search"], {});
    const defFiles = (out(asDefault) as { hits: Array<{ file: string }> }).hits.map((h) => h.file);
    expect(defFiles).toContain("deal.txt");
    expect(defFiles).not.toContain("ids.txt"); // Restricted needs an explicit grant

    const listed = await executeTool("list_files", {}, ctx, ["list_files"], { dataClearance: "internal" });
    expect((out(listed) as { files: Array<{ filename: string }> }).files.map((f) => f.filename)).toEqual(["brochure.txt"]);

    const blocked = await executeTool("read_file", { file_id: conf.id }, ctx, ["read_file"], { dataClearance: "internal" });
    expect(blocked.status).toBe("error");
    expect(errOf(blocked)).toContain("classified confidential");
    const r = await executeTool("read_file", { file_id: restricted.id }, ctx, ["read_file"], { dataClearance: "restricted" });
    expect(r.status).toBe("ok");
    expect((out(r) as { classification: string }).classification).toBe("restricted");
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='data.access_blocked' AND target_id=$2", [u.workspaceId, conf.id])).toBeTruthy();
  });

  it("only admins can lower a file's classification", async () => {
    const u = await makeUser("Class Lower");
    const f = await upload(u.workspaceId, u.userId, "x.txt", "Some text to classify here. ", "internal");
    expect((await classifyFile(u.workspaceId, f.id, "confidential", false)).file.classification).toBe("confidential");
    await expect(classifyFile(u.workspaceId, f.id, "internal", false)).rejects.toMatchObject({ status: 403 });
    expect((await classifyFile(u.workspaceId, f.id, "internal", true)).file.classification).toBe("internal");
    const other = await makeUser("Class Other");
    await expect(classifyFile(other.workspaceId, f.id, "public", true)).rejects.toMatchObject({ status: 404 });
  });
});

describe("classification flows through collaboration", () => {
  it("outputs inherit what was read; a hand-off above the recipient's clearance is blocked and recorded", async () => {
    const u = await makeUser("Class Flow");
    await upload(u.workspaceId, u.userId, "deal.txt", "Zanzibarcorp acquisition terms are confidential. ", "confidential");
    const writing = (await getAgentRecord(u.workspaceId, "writing"))!;
    await updateAgent(u.workspaceId, u.userId, "writing", { permissions: { ...writing.permissions, dataClearance: "internal" } });
    const definition = { steps: [
      { key: "find", agent: "research", title: "Search the knowledge base", instruction: "Search the knowledge base for Zanzibarcorp deal documents" },
      { key: "write", agent: "writing", title: "Write the brief", instruction: "Write a brief from the findings", depends_on: ["find"] },
    ] };
    const { workflow } = await createWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", body: { name: "Zanzibarcorp brief", description: "Zanzibarcorp deal brief", definition } });

    const run1 = await runWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: workflow.id, inputs: {} });
    expect(await runTask(run1.taskId)).toBe("failed");
    const steps = await query<{ step_key: string; status: string; output_meta: { classification?: string }; error: { message: string } | null }>(
      "SELECT step_key, status, output_meta, error FROM task_steps WHERE task_id=$1 ORDER BY position", [run1.taskId]);
    expect(steps[0]).toMatchObject({ status: "completed", output_meta: { classification: "confidential" } });
    expect(steps[1].status).toBe("failed");
    expect(steps[1].error!.message).toBe("Blocked by data policy: this step would receive confidential data, but writing is cleared for internal data only.");
    const handoff = await queryOne<{ status: string; data_classification: string; permission: { allowed: boolean; clearance: string }; content: string }>(
      "SELECT status, data_classification, permission, content FROM agent_messages WHERE task_id=$1 AND from_agent='research' AND to_agent='writing'", [run1.taskId]);
    expect(handoff).toMatchObject({ status: "blocked", data_classification: "confidential", permission: { allowed: false, clearance: "internal" } });
    expect(handoff!.content).toContain("withheld");
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='data.handoff_blocked'", [u.workspaceId])).toBeTruthy();

    // Raising the recipient's clearance lets the same workflow complete.
    await updateAgent(u.workspaceId, u.userId, "writing", { permissions: { ...writing.permissions, dataClearance: "confidential" } });
    const run2 = await runWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: workflow.id, inputs: {} });
    expect(await runTask(run2.taskId)).toBe("completed");
    const delegation = await queryOne<{ purpose: string; data_classification: string; permission: { allowed: boolean } }>(
      "SELECT purpose, data_classification, permission FROM agent_messages WHERE task_id=$1 AND kind='delegation' AND to_agent='writing'", [run2.taskId]);
    expect(delegation).toEqual({ purpose: "Write the brief", data_classification: "confidential", permission: { allowed: true, clearance: "confidential", level: "confidential" } });
  });
});

describe("memory classification", () => {
  it("agents only recall memory within clearance; restricted data never enters agent memory; proposals inherit the step's level", async () => {
    const { addMemory, updateMemory } = await import("@/lib/memory/store");
    const { handleChatMessage } = await import("@/lib/orchestrator/chat");
    const u = await makeUser("Mem Class");
    await addMemory({ workspaceId: u.workspaceId, scope: "workspace", kind: "fact", content: "Zanzibarcorp margin target is 31 percent", source: "user", classification: "confidential", createdBy: u.userId });
    await addMemory({ workspaceId: u.workspaceId, scope: "workspace", kind: "fact", content: "Zanzibarcorp prefers Arabic reports", source: "user", createdBy: u.userId });
    await expect(addMemory({ workspaceId: u.workspaceId, scope: "workspace", content: "Founder national ID 1234567890", source: "agent", classification: "restricted" }))
      .rejects.toThrow(/never stored in agent memory/);

    const ctx = ctxFor(u.workspaceId, u.userId);
    const asInternal = await executeTool("memory_search", { query: "Zanzibarcorp" }, ctx, ["memory_search"], { dataClearance: "internal" });
    const contents = (out(asInternal) as { memories: Array<{ content: string }> }).memories.map((m) => m.content);
    expect(contents).toEqual(["Zanzibarcorp prefers Arabic reports"]);
    const asDefault = await executeTool("memory_search", { query: "Zanzibarcorp" }, ctx, ["memory_search"], {});
    expect((out(asDefault) as { classification: string }).classification).toBe("confidential");

    // A memory proposed by a step that has read confidential data is stored as confidential.
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    const step = await queryOne<{ id: string }>("SELECT id FROM task_steps WHERE task_id=$1", [r.taskId]);
    await query(`UPDATE task_steps SET checkpoint='{"classification":"confidential"}'::jsonb WHERE id=$1`, [step!.id]);
    const proposed = await executeTool("propose_memory", { content: "Margins are under pressure this quarter", kind: "fact", scope: "workspace" },
      { ...ctx, taskId: r.taskId!, stepId: step!.id }, ["propose_memory"], {});
    const id = (out(proposed) as { id: string }).id;
    expect((await queryOne<{ classification: string }>("SELECT classification FROM memory_items WHERE id=$1", [id]))!.classification).toBe("confidential");

    // Lowering a memory's classification needs an admin.
    await expect(updateMemory(u.workspaceId, u.userId, id, { classification: "internal" })).rejects.toMatchObject({ status: 403 });
    expect((await updateMemory(u.workspaceId, u.userId, id, { classification: "internal" }, { canLower: true, isAdmin: true }))!.classification).toBe("internal");
  });
});

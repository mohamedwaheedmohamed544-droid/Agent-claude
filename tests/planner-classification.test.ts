/**
 * KM-3: the planner's LLM call carries the highest classification of the memory and attachments it includes, so
 * provider routing (classification ceilings) and the runtime cache treat that data correctly.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { query } from "@/lib/db";
import { ensureSystemAgents } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { addMemory } from "@/lib/memory/store";
import { makeUser } from "./helpers";

beforeAll(async () => {
  await ensureSystemAgents(true);
  await syncToolRegistry(true);
});

const TEXT = "Summarise the quarterly budget position";
const planLevels = async (workspaceId: string) =>
  (await query<{ classification: string }>("SELECT classification FROM llm_cache WHERE workspace_id=$1 AND purpose='planning'", [workspaceId])).map((r) => r.classification);
async function remember(workspaceId: string, classification: string) {
  await addMemory({ workspaceId, scope: "workspace", content: "The quarterly budget is 4.2M and is under review", source: "user", classification });
}
async function setAi(workspaceId: string, ai: Record<string, unknown>) {
  await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1", [workspaceId, JSON.stringify(ai)]);
}

describe("Planner classification (KM-3)", () => {
  it("plans with internal-only data at the internal level, as before", async () => {
    const u = await makeUser();
    await remember(u.workspaceId, "internal");
    await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: TEXT });
    expect(await planLevels(u.workspaceId)).toEqual(["internal"]);
  });

  it("routes and caches a plan that includes confidential memory at the confidential level", async () => {
    const u = await makeUser();
    await remember(u.workspaceId, "confidential");
    await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: TEXT });
    expect(await planLevels(u.workspaceId)).toEqual(["confidential"]);
  });

  it("never gives restricted memory to the planner, so planning still works under the default policy", async () => {
    const u = await makeUser();
    await remember(u.workspaceId, "restricted");
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: TEXT });
    expect(r.plan.steps.length + (r.plan.reply ? 1 : 0)).toBeGreaterThan(0);
    expect(await planLevels(u.workspaceId)).toEqual(["internal"]);
  });

  it("does not reuse a plan cached for internal data once the included data is more sensitive", async () => {
    const u = await makeUser();
    await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: TEXT });
    await remember(u.workspaceId, "confidential");
    await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: TEXT });
    expect((await planLevels(u.workspaceId)).sort()).toEqual(["confidential", "internal"]);
  });

  it("takes the classification of attached files into account", async () => {
    const u = await makeUser();
    const [f] = await query<{ id: string }>(
      "INSERT INTO knowledge_files(workspace_id, filename, mime_type, size_bytes, sha256, content, status, classification) VALUES ($1,'board.txt','text/plain',5,'z',$2,'ready','confidential') RETURNING id",
      [u.workspaceId, Buffer.from("board")]);
    await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: TEXT, fileIds: [f.id] });
    expect(await planLevels(u.workspaceId)).toEqual(["confidential"]);
  });

  it("does not downgrade a later turn once an earlier turn in the same conversation carried confidential memory, even after that memory is gone", async () => {
    const u = await makeUser();
    await remember(u.workspaceId, "confidential");
    const first = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: TEXT });
    // Remove the memory entirely: the second turn cannot re-retrieve it. Any "confidential" classification on the
    // second turn's planning call can only come from the conversation history this fix now carries forward.
    await query("DELETE FROM memory_items WHERE workspace_id=$1", [u.workspaceId]);
    await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", conversationId: first.conversationId, text: "What's the latest status on that?" });
    expect((await planLevels(u.workspaceId)).sort()).toEqual(["confidential", "confidential"]);
  });

  it("stores the turn's classification on the user message and the reply, not only the cache row", async () => {
    const u = await makeUser();
    await remember(u.workspaceId, "confidential");
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: TEXT });
    expect(r.userMessage.metadata.classification).toBe("confidential");
    expect(r.reply.metadata.classification).toBe("confidential");
  });

  it("refuses to plan when no approved provider may receive the included data", async () => {
    const u = await makeUser();
    await setAi(u.workspaceId, { approvedProviders: ["anthropic"], classificationCeiling: { anthropic: "internal", openai: "internal", google: "internal" } });
    await remember(u.workspaceId, "confidential");
    await expect(handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: TEXT })).rejects.toMatchObject({ code: "no_approved_provider" });
    expect(await planLevels(u.workspaceId)).toEqual([]);
  });
});

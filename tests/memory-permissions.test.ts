/**
 * Memory governance (found in the platform audit): approving an agent-proposed memory — including lessons from
 * feedback — is admin-only, and members may change or delete only memories they created or their personal ones.
 */
import { describe, expect, it } from "vitest";
import { addMemory, deleteMemory, updateMemory } from "@/lib/memory/store";
import { addMember, makeUser } from "./helpers";

describe("Memory permissions", () => {
  it("lets only admins approve proposed memories (agent lessons included)", async () => {
    const owner = await makeUser("Owner");
    const member = await makeUser("Member");
    await addMember(owner.workspaceId, member.userId, "member");
    const lesson = await addMemory({ workspaceId: owner.workspaceId, scope: "agent", agentSlug: "writing", kind: "workflow", source: "user", status: "proposed", content: "Always cite sources." });
    await expect(updateMemory(owner.workspaceId, member.userId, lesson.id, { status: "active" }, { isAdmin: false })).rejects.toMatchObject({ status: 403 });
    expect(await updateMemory(owner.workspaceId, owner.userId, lesson.id, { status: "active" }, { isAdmin: true })).toMatchObject({ status: "active" });
  });

  it("lets members change only what they created; admins can manage everything", async () => {
    const owner = await makeUser("Owner");
    const a = await makeUser("A");
    const b = await makeUser("B");
    await addMember(owner.workspaceId, a.userId, "member");
    await addMember(owner.workspaceId, b.userId, "member");
    const byA = await addMemory({ workspaceId: owner.workspaceId, scope: "workspace", source: "user", content: "Fiscal year starts in January.", createdBy: a.userId });
    await expect(updateMemory(owner.workspaceId, b.userId, byA.id, { content: "Changed by B" }, { isAdmin: false })).rejects.toMatchObject({ status: 403 });
    await expect(deleteMemory(owner.workspaceId, b.userId, byA.id, { isAdmin: false })).rejects.toMatchObject({ status: 403 });
    expect(await updateMemory(owner.workspaceId, a.userId, byA.id, { content: "Fiscal year starts in July." }, { isAdmin: false })).toMatchObject({ content: "Fiscal year starts in July." });
    expect(await deleteMemory(owner.workspaceId, owner.userId, byA.id, { isAdmin: true })).toBe(true);
    const personal = await addMemory({ workspaceId: owner.workspaceId, scope: "user", userId: b.userId, source: "user", content: "I prefer short answers." });
    expect(await deleteMemory(owner.workspaceId, b.userId, personal.id, { isAdmin: false })).toBe(true);
  });
});

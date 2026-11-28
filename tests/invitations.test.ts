import { describe, it, expect } from "vitest";
import { query, queryOne } from "@/lib/db";
import { acceptInvitation, createInvitation, describeInvitation, listInvitations, revokeInvitation } from "@/lib/invitations";
import { getMembership } from "@/lib/auth/session";
import { makeUser } from "./helpers";

describe("workspace invitations", () => {
  it("nobody joins until they accept with the invited email; links are single-use", async () => {
    const owner = await makeUser("Inv Owner");
    const guest = await makeUser("Inv Guest");
    const other = await makeUser("Inv Other");
    const { token, invitation } = await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: guest.email.toUpperCase(), role: "member" });
    expect(invitation.email).toBe(guest.email);
    expect(await getMembership(guest.userId, owner.workspaceId)).toBeNull(); // not added yet
    // Only the hash is stored.
    expect(await queryOne("SELECT 1 FROM workspace_invitations WHERE token_hash=$1", [token])).toBeNull();
    expect((await describeInvitation(token)).status).toBe("pending");

    await expect(acceptInvitation({ token, userId: other.userId, userEmail: other.email })).rejects.toMatchObject({ status: 403 });
    const r = await acceptInvitation({ token, userId: guest.userId, userEmail: guest.email });
    expect(r).toEqual({ workspaceId: owner.workspaceId, role: "member" });
    expect((await getMembership(guest.userId, owner.workspaceId))!.role).toBe("member");
    await expect(acceptInvitation({ token, userId: guest.userId, userEmail: guest.email })).rejects.toMatchObject({ status: 409 });
    expect((await describeInvitation(token)).status).toBe("accepted");
    expect(await listInvitations(owner.workspaceId)).toEqual([]);
  });

  it("does not reveal whether an email has an account; refuses current members", async () => {
    const owner = await makeUser("Inv Neutral");
    const existing = await makeUser("Inv Existing");
    const a = await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: existing.email, role: "viewer" });
    const b = await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: "nobody-yet@example.com", role: "viewer" });
    expect(Object.keys(a.invitation).sort()).toEqual(Object.keys(b.invitation).sort());
    await expect(createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: owner.email, role: "admin" })).rejects.toMatchObject({ status: 409 });
  });

  it("revoked, replaced and expired links cannot be used", async () => {
    const owner = await makeUser("Inv Revoke");
    const guest = await makeUser("Inv Revoke Guest");
    const first = await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: guest.email, role: "member" });
    const second = await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: guest.email, role: "admin" });
    await expect(acceptInvitation({ token: first.token, userId: guest.userId, userEmail: guest.email })).rejects.toMatchObject({ status: 409 });
    await revokeInvitation(owner.workspaceId, second.invitation.id, owner.userId);
    await expect(acceptInvitation({ token: second.token, userId: guest.userId, userEmail: guest.email })).rejects.toMatchObject({ status: 409 });
    const third = await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: guest.email, role: "member" });
    await query("UPDATE workspace_invitations SET expires_at = now() - interval '1 minute' WHERE id=$1", [third.invitation.id]);
    await expect(acceptInvitation({ token: third.token, userId: guest.userId, userEmail: guest.email })).rejects.toMatchObject({ status: 409 });
    await expect(describeInvitation("not-a-real-token-at-all-xx")).rejects.toMatchObject({ status: 404 });
    // Another tenant cannot revoke this workspace's invitations.
    const tenantB = await makeUser("Inv Tenant B");
    const fourth = await createInvitation({ workspaceId: owner.workspaceId, invitedBy: owner.userId, email: "x@example.com", role: "member" });
    await expect(revokeInvitation(tenantB.workspaceId, fourth.invitation.id, tenantB.userId)).rejects.toMatchObject({ status: 404 });
  });
});

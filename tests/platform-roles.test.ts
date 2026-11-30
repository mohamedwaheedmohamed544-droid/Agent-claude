/**
 * Platform roles (Super Admin blueprint, Phase 1 step 1): the permission matrix, session derivation, and role changes
 * that can never leave the platform without an owner. Real PostgreSQL.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { query } from "@/lib/db";
import { createSession, userFromToken } from "@/lib/auth/session";
import { grantPlatformRole, listPlatformRoles, revokePlatformRole } from "@/lib/platform/role-store";
import { hasPlatformPermission, PLATFORM_PERMISSIONS, PLATFORM_ROLES, requirePlatformPermission } from "@/lib/platform/roles";
import { makeUser } from "./helpers";

describe("Permission matrix", () => {
  it("only the owner manages roles and encryption keys", () => {
    for (const role of PLATFORM_ROLES) {
      expect(hasPlatformPermission(role, "platform.roles.manage")).toBe(role === "owner");
      expect(hasPlatformPermission(role, "platform.encryption.manage")).toBe(role === "owner");
    }
  });
  it("customers (no platform role) have no platform permission at all", () => {
    for (const p of Object.keys(PLATFORM_PERMISSIONS) as Array<keyof typeof PLATFORM_PERMISSIONS>) {
      expect(hasPlatformPermission(null, p)).toBe(false);
      expect(hasPlatformPermission(undefined, p)).toBe(false);
      expect(() => requirePlatformPermission({ platformRole: null, mfaVerified: true }, p)).toThrow(expect.objectContaining({ status: 403 }));
    }
  });
  it("finance sees usage but not platform health; support sees health but not usage", () => {
    expect(hasPlatformPermission("finance", "platform.usage.view")).toBe(true);
    expect(hasPlatformPermission("finance", "platform.health.view")).toBe(false);
    expect(hasPlatformPermission("support", "platform.health.view")).toBe(true);
    expect(hasPlatformPermission("support", "platform.usage.view")).toBe(false);
    expect(hasPlatformPermission("readonly", "platform.customers.view")).toBe(true);
  });
  it("rejects unknown role strings", () => {
    expect(hasPlatformPermission("superuser" as never, "platform.customers.view")).toBe(false);
  });
});

describe("Platform role store", () => {
  // platform_roles is global; this file is its only writer in the shared test database.
  beforeEach(async () => { await query("DELETE FROM platform_roles"); });

  it("the session carries the platform role; isPlatformAdmin means owner only", async () => {
    const owner = await makeUser("Owner");
    const support = await makeUser("Support");
    const customer = await makeUser("Customer");
    await grantPlatformRole({ userId: owner.userId, role: "owner", grantedBy: null });
    await grantPlatformRole({ userId: support.userId, role: "support", grantedBy: owner.userId });
    const session = async (id: string) => userFromToken((await createSession(id)).token);
    expect(await session(owner.userId)).toMatchObject({ platformRole: "owner", isPlatformAdmin: true });
    expect(await session(support.userId)).toMatchObject({ platformRole: "support", isPlatformAdmin: false });
    expect(await session(customer.userId)).toMatchObject({ platformRole: null, isPlatformAdmin: false });
  });

  it("a workspace owner gets no platform role from their workspace role", async () => {
    const u = await makeUser("Workspace owner");
    expect((await userFromToken((await createSession(u.userId)).token))!.platformRole).toBeNull();
  });

  it("the last owner cannot be demoted or revoked; with two owners one can step down", async () => {
    const a = await makeUser("A");
    const b = await makeUser("B");
    await grantPlatformRole({ userId: a.userId, role: "owner", grantedBy: null });
    await expect(grantPlatformRole({ userId: a.userId, role: "readonly", grantedBy: null })).rejects.toMatchObject({ status: 409 });
    await expect(revokePlatformRole(a.userId)).rejects.toMatchObject({ status: 409 });
    await grantPlatformRole({ userId: b.userId, role: "owner", grantedBy: a.userId });
    await grantPlatformRole({ userId: a.userId, role: "readonly", grantedBy: b.userId });
    expect((await listPlatformRoles()).map((r) => [r.userId, r.role]).sort()).toEqual([[a.userId, "readonly"], [b.userId, "owner"]].sort());
  });

  it("two owners revoking each other at the same time leave exactly one owner", async () => {
    const a = await makeUser("A");
    const b = await makeUser("B");
    await grantPlatformRole({ userId: a.userId, role: "owner", grantedBy: null });
    await grantPlatformRole({ userId: b.userId, role: "owner", grantedBy: null });
    const results = await Promise.allSettled([revokePlatformRole(a.userId), revokePlatformRole(b.userId)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    expect((await listPlatformRoles()).filter((r) => r.role === "owner")).toHaveLength(1);
  });

  it("grants are recorded with who granted them, and unknown roles or users are refused", async () => {
    const a = await makeUser("A");
    const b = await makeUser("B");
    await grantPlatformRole({ userId: a.userId, role: "owner", grantedBy: null });
    await grantPlatformRole({ userId: b.userId, role: "finance", grantedBy: a.userId });
    expect((await listPlatformRoles()).find((r) => r.userId === b.userId)).toMatchObject({ role: "finance", grantedBy: a.userId });
    await expect(grantPlatformRole({ userId: b.userId, role: "root" as never, grantedBy: null })).rejects.toMatchObject({ status: 400 });
    await expect(grantPlatformRole({ userId: "00000000-0000-0000-0000-000000000000", role: "support", grantedBy: null })).rejects.toMatchObject({ status: 404 });
  });

  it("deleting a user removes their platform role", async () => {
    const a = await makeUser("A");
    await grantPlatformRole({ userId: a.userId, role: "support", grantedBy: null });
    await query("UPDATE users SET last_workspace_id=NULL WHERE id=$1", [a.userId]);
    await query("DELETE FROM workspaces WHERE owner_id=$1", [a.userId]);
    await query("DELETE FROM users WHERE id=$1", [a.userId]);
    expect(await listPlatformRoles()).toHaveLength(0);
  });
});

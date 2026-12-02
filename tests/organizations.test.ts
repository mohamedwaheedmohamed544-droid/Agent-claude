/**
 * Organization accounts (Product Master V1.1 §5): organizations own workspaces; organization owners/admins get
 * workspace 'admin' (never 'owner') on exactly the workspaces their organization owns, resolved in getMembership,
 * which every workspace-scoped route uses. Covers isolation between organizations, role rules and audit.
 */
import { describe, expect, it } from "vitest";
import { getMembership, listMemberships } from "@/lib/auth/session";
import { query, queryOne } from "@/lib/db";
import {
  addOrgMember, attachWorkspace, createOrganization, createOrgWorkspace, deleteOrganization, detachWorkspace,
  leaveOrganization, listOrganizations, organizationAudit, organizationOverview, requireOrgRole, updateOrgMember,
} from "@/lib/organizations";
import { makeUser, recordCreditUse } from "./helpers";

async function orgWithAdmin() {
  const owner = await makeUser("Org Owner");
  const admin = await makeUser("Org Admin");
  const { id: orgId } = await createOrganization(owner.userId, "Acme");
  await addOrgMember(orgId, owner.userId, admin.email, "admin");
  return { owner, admin, orgId };
}

describe("Organizations: access resolution", () => {
  it("gives organization admins workspace admin (not owner) on the organization's workspaces only", async () => {
    const { owner, admin, orgId } = await orgWithAdmin();
    const wsId = await createOrgWorkspace(orgId, owner.userId, "Acme Sales");
    expect(await getMembership(owner.userId, wsId)).toMatchObject({ role: "owner", via: "workspace", organizationName: "Acme" });
    expect(await getMembership(admin.userId, wsId)).toMatchObject({ role: "admin", via: "organization", organizationId: orgId });
    // The admin's own individual workspace is untouched, and the owner gains nothing on it.
    expect(await getMembership(admin.userId, admin.workspaceId)).toMatchObject({ role: "owner", organizationId: null });
    expect(await getMembership(owner.userId, admin.workspaceId)).toBeNull();
    expect((await listMemberships(admin.userId)).map((m) => m.workspaceId)).toEqual(expect.arrayContaining([admin.workspaceId, wsId]));
  });

  it("gives organization members (not admins) no workspace access, and outsiders nothing", async () => {
    const { owner, orgId } = await orgWithAdmin();
    const member = await makeUser("Plain Member");
    const outsider = await makeUser("Outsider");
    await addOrgMember(orgId, owner.userId, member.email, "member");
    const wsId = await createOrgWorkspace(orgId, owner.userId, "Acme Ops");
    expect(await getMembership(member.userId, wsId)).toBeNull();
    expect(await getMembership(outsider.userId, wsId)).toBeNull();
    await expect(requireOrgRole(orgId, outsider.userId, "member")).rejects.toMatchObject({ status: 404 });
    await expect(requireOrgRole(orgId, member.userId, "admin")).rejects.toMatchObject({ status: 403 });
  });

  it("keeps organizations isolated from each other", async () => {
    const a = await orgWithAdmin();
    const b = await orgWithAdmin();
    const wsB = await createOrgWorkspace(b.orgId, b.owner.userId, "Beta HQ");
    expect(await getMembership(a.admin.userId, wsB)).toBeNull();
    expect(await getMembership(a.owner.userId, wsB)).toBeNull();
    await expect(organizationOverview(b.orgId).then(() => requireOrgRole(b.orgId, a.owner.userId, "member"))).rejects.toMatchObject({ status: 404 });
  });

  it("revokes derived access as soon as the admin is removed or the workspace is detached", async () => {
    const { owner, admin, orgId } = await orgWithAdmin();
    const wsId = await createOrgWorkspace(orgId, owner.userId, "Acme Finance");
    expect(await getMembership(admin.userId, wsId)).not.toBeNull();
    await updateOrgMember(orgId, owner.userId, admin.userId, { role: "member" });
    expect(await getMembership(admin.userId, wsId)).toBeNull();
    await updateOrgMember(orgId, owner.userId, admin.userId, { role: "admin" });
    expect(await getMembership(admin.userId, wsId)).not.toBeNull();
    await detachWorkspace(orgId, owner.userId, wsId);
    expect(await getMembership(admin.userId, wsId)).toBeNull();
    expect(await getMembership(owner.userId, wsId)).toMatchObject({ role: "owner", organizationId: null });
  });

  it("keeps a direct higher role when someone is also an organization admin", async () => {
    const { owner, admin, orgId } = await orgWithAdmin();
    await attachWorkspace(orgId, admin.userId, admin.workspaceId);
    expect(await getMembership(admin.userId, admin.workspaceId)).toMatchObject({ role: "owner", via: "workspace" });
    expect(await getMembership(owner.userId, admin.workspaceId)).toMatchObject({ role: "admin", via: "organization" });
  });
});

describe("Organizations: workspace ownership rules", () => {
  it("only the workspace owner can move a workspace in, and not out of another organization", async () => {
    const { owner, orgId } = await orgWithAdmin();
    const other = await orgWithAdmin();
    // A workspace admin (not owner) cannot hand the workspace to an organization.
    await query("INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'admin')", [other.admin.workspaceId, owner.userId]);
    await expect(attachWorkspace(orgId, owner.userId, other.admin.workspaceId)).rejects.toMatchObject({ status: 403 });
    await attachWorkspace(other.orgId, other.admin.userId, other.admin.workspaceId);
    await addOrgMember(orgId, owner.userId, other.admin.email, "admin");
    await expect(attachWorkspace(orgId, other.admin.userId, other.admin.workspaceId)).rejects.toMatchObject({ status: 409, code: "already_in_organization" });
  });

  it("refuses to delete an organization that still owns workspaces", async () => {
    const { owner, orgId } = await orgWithAdmin();
    const wsId = await createOrgWorkspace(orgId, owner.userId, "Acme Temp");
    await expect(deleteOrganization(orgId, owner.userId)).rejects.toMatchObject({ status: 409 });
    await detachWorkspace(orgId, owner.userId, wsId);
    await deleteOrganization(orgId, owner.userId);
    expect(await queryOne("SELECT 1 FROM organizations WHERE id=$1", [orgId])).toBeNull();
  });
});

describe("Organizations: roles and audit", () => {
  it("lets only owners manage owners and protects the last owner", async () => {
    const { owner, admin, orgId } = await orgWithAdmin();
    const third = await makeUser("Third");
    await expect(addOrgMember(orgId, admin.userId, third.email, "owner")).rejects.toMatchObject({ status: 403 });
    await addOrgMember(orgId, admin.userId, third.email, "member");
    await expect(updateOrgMember(orgId, admin.userId, owner.userId, { remove: true })).rejects.toMatchObject({ status: 403 });
    await expect(updateOrgMember(orgId, owner.userId, owner.userId, { remove: true })).rejects.toMatchObject({ code: "last_owner" });
    await expect(addOrgMember(orgId, owner.userId, "nobody@nowhere.test", "member")).rejects.toMatchObject({ code: "account_not_found" });
    await expect(addOrgMember(orgId, owner.userId, third.email, "admin")).rejects.toMatchObject({ code: "already_member" });
    expect((await listOrganizations(third.userId))[0]).toMatchObject({ id: orgId, role: "member" });
  });

  it("shows counts and credit usage in the overview (not workspace content) and audits every change", async () => {
    const { owner, orgId } = await orgWithAdmin();
    const wsId = await createOrgWorkspace(orgId, owner.userId, "Acme Marketing");
    await query("INSERT INTO usage_records(workspace_id, model, purpose, prompt_tokens, completion_tokens, cost_usd) VALUES ($1,'seed','test',1500,1000,2.5)", [wsId]);
    await recordCreditUse(wsId, 2_500);
    const o = await organizationOverview(orgId);
    expect(o.workspaces).toEqual([expect.objectContaining({ id: wsId, name: "Acme Marketing", monthCredits: 2500, members: 1 })]);
    expect(o.totals.monthCredits).toBe(2500);
    expect(JSON.stringify(o)).not.toMatch(/usd|cost|token/i); // customers see credits only
    expect(Object.keys(o.workspaces[0]).sort()).toEqual(["agents", "id", "members", "monthCredits", "monthlyCreditLimit", "name", "owner", "tasks30d"]);
    const actions = (await organizationAudit(orgId)).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["organization.created", "organization.member_added", "organization.workspace_created"]));
  });

  it("lets any member leave, except the last owner", async () => {
    const { owner, admin, orgId } = await orgWithAdmin();
    const member = await makeUser("Leaver");
    await addOrgMember(orgId, owner.userId, member.email, "member");
    await leaveOrganization(orgId, member.userId);
    await expect(requireOrgRole(orgId, member.userId, "member")).rejects.toMatchObject({ status: 404 });
    await expect(leaveOrganization(orgId, owner.userId)).rejects.toMatchObject({ code: "last_owner" });
    await updateOrgMember(orgId, owner.userId, admin.userId, { role: "owner" });
    await leaveOrganization(orgId, owner.userId);
    expect((await listOrganizations(owner.userId)).find((o) => o.id === orgId)).toBeUndefined();
  });
});

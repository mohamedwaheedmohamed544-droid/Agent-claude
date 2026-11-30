/**
 * Customers & Tenants (Super Admin blueprint, Phase 1 step 5): customers are organizations and unattached workspaces;
 * counts are right; usage only when requested; search and paging; and no customer content ever leaves this module.
 * Real PostgreSQL.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { query, queryOne } from "@/lib/db";
import { getCustomer, listCustomers } from "@/lib/platform/customers";
import { addMember, makeUser } from "./helpers";

const SECRET = `SECRET-${randomUUID()}`;

/** An organization with two workspaces (owner + one extra member each), plus planted content that must never appear. */
async function makeOrgCustomer(name: string) {
  const owner = await makeUser(`${name} owner`);
  const org = (await queryOne<{ id: string }>("INSERT INTO organizations(name, created_by) VALUES ($1,$2) RETURNING id", [name, owner.userId]))!.id;
  await query("INSERT INTO organization_members(organization_id, user_id, role) VALUES ($1,$2,'owner')", [org, owner.userId]);
  const second = (await queryOne<{ id: string }>("INSERT INTO workspaces(name, owner_id) VALUES ($1,$2) RETURNING id", [`${name} branch`, owner.userId]))!.id;
  await query("INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'owner')", [second, owner.userId]);
  await query("UPDATE workspaces SET organization_id=$1 WHERE id = ANY($2::uuid[])", [org, [owner.workspaceId, second]]);
  const staff = await makeUser(`${name} staff`);
  await addMember(owner.workspaceId, staff.userId, "member");
  await addMember(second, staff.userId, "viewer"); // same person in two workspaces counts once
  await query("INSERT INTO tasks(workspace_id, created_by, title, objective, result, status) VALUES ($1,$2,$3,$3,$3,'completed'), ($1,$2,$3,$3,NULL,'running')",
    [owner.workspaceId, owner.userId, `${SECRET} task text`]);
  const conv = (await queryOne<{ id: string }>("INSERT INTO conversations(workspace_id, user_id, title) VALUES ($1,$2,$3) RETURNING id", [second, owner.userId, `${SECRET} conversation`]))!.id;
  await query("INSERT INTO messages(workspace_id, conversation_id, role, content) VALUES ($1,$2,'user',$3)", [second, conv, `${SECRET} message`]);
  await query("INSERT INTO integrations(workspace_id, provider, status, account_label, encrypted_tokens) VALUES ($1,'google','connected',$2,$2)", [second, `${SECRET}@customer.example`]);
  await query(`INSERT INTO usage_records(workspace_id, model, purpose, prompt_tokens, completion_tokens, cost_usd, provider, created_at)
               VALUES ($1,'m','step',100,50,1.25,'anthropic', now()), ($2,'m','step',10,5,0.75,'openai', now()), ($1,'m','step',999,999,99,'anthropic', now() - interval '40 days')`,
    [owner.workspaceId, second]);
  return { org, owner, staff, workspaces: [owner.workspaceId, second] };
}

describe("Customer list", () => {
  it("lists organizations and unattached workspaces; an organization's workspaces are not separate customers", async () => {
    const c = await makeOrgCustomer(`Acme ${randomUUID().slice(0, 6)}`);
    const solo = await makeUser("Solo shop");
    const all = await listCustomers({ q: null, pageSize: 100, includeUsage: false });
    const byId = new Map(all.customers.map((x) => [`${x.kind}:${x.id}`, x]));
    expect(byId.has(`organization:${c.org}`)).toBe(true);
    expect(byId.has(`workspace:${solo.workspaceId}`)).toBe(true);
    for (const w of c.workspaces) expect(byId.has(`workspace:${w}`)).toBe(false);
  });

  it("counts workspaces, distinct members, tasks and last activity", async () => {
    const name = `Counts ${randomUUID().slice(0, 6)}`;
    const c = await makeOrgCustomer(name);
    const row = (await listCustomers({ q: name, includeUsage: false })).customers.find((x) => x.id === c.org)!;
    expect(row).toMatchObject({ kind: "organization", id: c.org, name, workspaces: 2, members: 2, tasks: 2, deletionScheduled: 0 });
    expect(row.owner).toMatchObject({ email: c.owner.email });
    expect(row.lastActivityAt).not.toBeNull();
    expect(row.usage30d).toBeUndefined();
  });

  it("includes 30-day usage only when allowed, excluding older records", async () => {
    const name = `Usage ${randomUUID().slice(0, 6)}`;
    const c = await makeOrgCustomer(name);
    const row = (await listCustomers({ q: name, includeUsage: true })).customers.find((x) => x.id === c.org)!;
    expect(row.usage30d).toEqual({ costUsd: 2, tokens: 165, requests: 2 });
  });

  it("searches by name or owner email (wildcards are literal) and pages", async () => {
    const tag = randomUUID().slice(0, 8);
    const c = await makeOrgCustomer(`Search ${tag}`);
    // Matches the organization and the staff member's own workspace ("Search <tag> staff's workspace"), nothing else.
    expect((await listCustomers({ q: tag, includeUsage: false })).customers.map((x) => x.kind).sort()).toEqual(["organization", "workspace"]);
    expect((await listCustomers({ q: `Search ${tag} owner`, includeUsage: false })).customers).toHaveLength(0); // the owner's workspace moved into the org
    expect((await listCustomers({ q: c.owner.email.toUpperCase(), includeUsage: false })).customers.map((x) => x.id)).toContain(c.org);
    expect((await listCustomers({ q: "%", includeUsage: false })).total).toBe(0);
    const p1 = await listCustomers({ q: null, page: 1, pageSize: 2, includeUsage: false });
    const p2 = await listCustomers({ q: null, page: 2, pageSize: 2, includeUsage: false });
    expect(p1.customers).toHaveLength(2);
    expect(p1.total).toBeGreaterThan(2);
    expect(p2.customers.map((x) => x.id)).not.toContain(p1.customers[0].id);
  });
});

describe("Customer detail", () => {
  it("shows workspaces, people and integrations by provider and status, with usage only when allowed", async () => {
    const c = await makeOrgCustomer(`Detail ${randomUUID().slice(0, 6)}`);
    const d = (await getCustomer("organization", c.org, true))!;
    expect(d.workspaceList.map((w) => w.id).sort()).toEqual([...c.workspaces].sort());
    const main = d.workspaceList.find((w) => w.id === c.owner.workspaceId)!;
    expect(main.tasksByStatus).toEqual({ completed: 1, running: 1 });
    const branch = d.workspaceList.find((w) => w.id === c.workspaces[1])!;
    expect(branch.integrations).toEqual([{ provider: "google", status: "connected" }]);
    expect(d.memberList.filter((m) => m.via === "organization").map((m) => m.email)).toEqual([c.owner.email]);
    expect(d.memberList.filter((m) => m.email === c.staff.email).map((m) => m.role).sort()).toEqual(["member", "viewer"]);
    expect(d.usageByProvider30d).toEqual([
      { provider: "anthropic", costUsd: 1.25, tokens: 150, requests: 1 },
      { provider: "openai", costUsd: 0.75, tokens: 15, requests: 1 },
    ]);
    const noUsage = (await getCustomer("organization", c.org, false))!;
    expect(noUsage.usage30d).toBeUndefined();
    expect(noUsage.usageByProvider30d).toBeUndefined();
    expect(noUsage.workspaceList.every((w) => w.usage30d === undefined)).toBe(true);
  });

  it("never returns customer content: task text, conversations, messages, integration labels or tokens", async () => {
    const name = `Leak ${randomUUID().slice(0, 6)}`;
    const c = await makeOrgCustomer(name);
    const out = JSON.stringify([
      await listCustomers({ q: name, includeUsage: true }),
      await getCustomer("organization", c.org, true),
      await getCustomer("workspace", (await makeUser()).workspaceId, true),
    ]);
    expect(out).not.toContain(SECRET);
  });

  it("an organization's workspace is not a standalone customer; unknown ids return null", async () => {
    const c = await makeOrgCustomer(`Null ${randomUUID().slice(0, 6)}`);
    expect(await getCustomer("workspace", c.workspaces[0], false)).toBeNull();
    expect(await getCustomer("organization", c.workspaces[0], false)).toBeNull();
    expect(await getCustomer("organization", randomUUID(), false)).toBeNull();
    const solo = await makeUser("Solo");
    expect((await getCustomer("workspace", solo.workspaceId, false))!).toMatchObject({ kind: "workspace", workspaces: 1, members: 1 });
  });
});

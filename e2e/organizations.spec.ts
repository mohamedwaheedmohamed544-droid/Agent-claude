import { test, expect, request as pwRequest } from "@playwright/test";
import { signup, PASSWORD } from "./helpers";

/**
 * Organization accounts through the real HTTP routes: an organization admin reaches an organization workspace via
 * workspaceRoute (x-nexus-workspace), an outsider is refused, detaching revokes access, and the page renders.
 */
test("organization admins administer organization workspaces; outsiders cannot", async ({ baseURL, page }) => {
  const owner = await pwRequest.newContext({ baseURL });
  const admin = await pwRequest.newContext({ baseURL });
  const outsider = await pwRequest.newContext({ baseURL });
  await signup(owner, "Org Owner");
  const adminUser = await signup(admin, "Org Admin");
  await signup(outsider, "Outsider");

  const org = await owner.post("/api/organizations", { data: { name: "E2E Holding" } });
  expect(org.status(), await org.text()).toBe(201);
  const orgId = (await org.json()).organization.id as string;
  expect((await owner.post(`/api/organizations/${orgId}/members`, { data: { email: adminUser.email, role: "admin" } })).status()).toBe(201);
  const ws = await owner.post(`/api/organizations/${orgId}/workspaces`, { data: { name: "E2E Holding Sales" } });
  expect(ws.status(), await ws.text()).toBe(201);
  const wsId = (await ws.json()).id as string;
  const into = { headers: { "x-nexus-workspace": wsId } };

  // The org admin can use admin-only workspace routes without being a direct member.
  expect((await admin.get("/api/settings", into)).status()).toBe(200);
  const patch = await admin.patch("/api/settings", { ...into, data: { maxParallelSteps: 2 } });
  expect(patch.status(), await patch.text()).toBe(200);
  expect((await admin.get("/api/workspaces")).ok()).toBeTruthy();
  const list = (await (await admin.get("/api/workspaces")).json()).workspaces as Array<{ workspaceId: string; role: string; via: string; organizationName: string }>;
  expect(list.find((w) => w.workspaceId === wsId)).toMatchObject({ role: "admin", via: "organization", organizationName: "E2E Holding" });

  // Outsiders: no workspace access, and the organization does not exist for them.
  expect((await outsider.get("/api/settings", into)).status()).toBe(403);
  expect((await outsider.get(`/api/organizations/${orgId}`)).status()).toBe(404);
  expect((await outsider.post(`/api/organizations/${orgId}/members`, { data: { email: "x@example.com", role: "admin" } })).status()).toBe(404);

  // The workspace members screen shows who has access through the organization.
  const members = await (await owner.get("/api/workspaces/members", into)).json();
  expect(members.organizationAccess.map((p: { email: string }) => p.email)).toContain(adminUser.email);

  // Detaching revokes the admin's access immediately.
  expect((await owner.delete(`/api/organizations/${orgId}/workspaces`, { data: { workspaceId: wsId } })).status()).toBe(200);
  expect((await admin.get("/api/settings", into)).status()).toBe(403);

  // The page renders for the owner.
  const login = await page.request.post("/api/auth/login", { data: { email: (await (await owner.get("/api/auth/me")).json()).user.email, password: PASSWORD } });
  expect(login.status()).toBe(200);
  await page.goto("/organizations");
  await expect(page.getByRole("heading", { name: "Organization" })).toBeVisible();
  await expect(page.getByText("E2E Holding").first()).toBeVisible();
  await Promise.all([owner.dispose(), admin.dispose(), outsider.dispose()]);
});

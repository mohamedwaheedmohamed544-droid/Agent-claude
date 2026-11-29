import { test, expect, request as pwRequest } from "@playwright/test";
import { inviteAndAccept, signup, PASSWORD } from "./helpers";

/**
 * Data export and deletion through the real routes: the owner downloads a streamed export without secrets; an admin
 * cannot export or delete; scheduling deletion needs the exact name, stops work (the stop cannot be released) and
 * shows a banner to every member; cancelling restores work.
 */
test("workspace export and scheduled deletion", async ({ baseURL, page }) => {
  const owner = await pwRequest.newContext({ baseURL });
  const admin = await pwRequest.newContext({ baseURL });
  const o = await signup(owner, "Data Owner");
  const a = await signup(admin, "Data Admin");
  await inviteAndAccept(owner, admin, a.email, "admin");
  const into = { headers: { "x-nexus-workspace": o.workspaceId } };

  const exp = await owner.get("/api/workspaces/export", into);
  expect(exp.status()).toBe(200);
  expect(exp.headers()["content-type"]).toContain("application/x-ndjson");
  expect(exp.headers()["content-disposition"]).toContain("attachment");
  const body = await exp.text();
  const lines = body.trim().split("\n").map((l) => JSON.parse(l));
  expect(lines[0]).toMatchObject({ type: "meta", format: "nexus-workspace-export/1" });
  expect(lines.at(-1).type).toBe("end");
  expect(lines.some((l) => l.table === "members" && l.data.email === o.email)).toBe(true);
  expect(body).not.toContain("password_hash");
  expect(body).not.toContain(PASSWORD);

  expect((await admin.get("/api/workspaces/export", into)).status()).toBe(403);
  const name = (await (await owner.get("/api/settings", into)).json()).workspaceName as string;
  expect((await admin.post("/api/workspaces/deletion", { ...into, data: { confirmName: name } })).status()).toBe(403);
  expect((await owner.post("/api/workspaces/deletion", { ...into, data: { confirmName: "not the name" } })).status()).toBe(400);

  const sched = await owner.post("/api/workspaces/deletion", { ...into, data: { confirmName: name } });
  expect(sched.status(), await sched.text()).toBe(200);
  expect((await (await admin.get("/api/auth/me", into)).json()).emergencyStop).toBe(true);
  const release = await admin.post("/api/settings/emergency-stop", { ...into, data: { active: false } });
  expect(release.status()).toBe(409);
  expect((await admin.patch("/api/settings", { ...into, data: { emergencyStop: false } })).status()).toBe(409);

  // Every member sees the banner.
  expect((await page.request.post("/api/auth/login", { data: { email: a.email, password: PASSWORD } })).status()).toBe(200);
  await page.request.put("/api/workspaces", { data: { workspaceId: o.workspaceId } });
  await page.goto("/");
  await expect(page.getByRole("alert").filter({ hasText: /permanently deleted/ })).toBeVisible();

  expect((await owner.delete("/api/workspaces/deletion", into)).status()).toBe(200);
  const me = await (await owner.get("/api/auth/me", into)).json();
  expect(me).toMatchObject({ emergencyStop: false, deletionScheduledFor: null });
  await Promise.all([owner.dispose(), admin.dispose()]);
});

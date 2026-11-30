import { expect, request as pwRequest, test } from "@playwright/test";
import { Client } from "pg";
import { timeStep, totpAt } from "../src/lib/auth/totp";
import { PASSWORD, signup } from "./helpers";

/** Platform audit log over HTTP: access needs the owner role and an MFA-verified session; actions and refusals are recorded. */
const DB = process.env.E2E_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/nexus_e2e";

async function setRole(userId: string, role: string | null) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  try {
    if (role) await c.query("INSERT INTO platform_roles(user_id, role) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET role=EXCLUDED.role", [userId, role]);
    else await c.query("DELETE FROM platform_roles WHERE user_id=$1", [userId]);
  } finally { await c.end(); }
}

test("platform owner: refused until MFA, then sees an intact audit log with their actions", async ({ baseURL }) => {
  const customer = await pwRequest.newContext({ baseURL });
  await signup(customer);
  expect((await customer.get("/api/admin/audit")).status()).toBe(403);

  const ctx = await pwRequest.newContext({ baseURL });
  const { user } = await signup(ctx);
  await setRole(user.id, "owner");
  const refused = await ctx.get("/api/admin/audit");
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error.code).toBe("mfa_required");

  const setup = await (await ctx.post("/api/auth/mfa/setup", { data: { password: PASSWORD } })).json();
  expect((await ctx.post("/api/auth/mfa/enable", { data: { code: totpAt(setup.secret, timeStep() - 1) } })).status()).toBe(200);
  expect((await ctx.post("/api/admin/encryption", { headers: { origin: baseURL! } })).status()).toBe(200);

  const res = await ctx.get(`/api/admin/audit?verify=1&actor=${user.id}`);
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json();
  expect(body.integrity).toMatchObject({ ok: true });
  const actions = body.entries.map((e: { action: string }) => e.action);
  expect(actions).toEqual(expect.arrayContaining(["platform.access.denied", "platform.mfa.enabled", "platform.encryption.reencrypted"]));
  await setRole(user.id, null);
});

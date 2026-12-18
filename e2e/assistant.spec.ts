import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { digest, opaque } from "../src/lib/mcp/oauth";
import { guardedSql } from "./db-guard";
import { PASSWORD, signup } from "./helpers";

test.beforeAll(async ({baseURL}) => {
  expect(new URL(baseURL!).hostname).toBe("localhost");
  await guardedSql(readFileSync("db/proposals/assistant-consent.sql","utf8"));
});

for (const [provider,clientId,redirect] of [
  ["Claude","fixture","https://assistant.invalid/callback"],
  ["ChatGPT","chat-fixture","https://chat.invalid/callback"],
]) test(provider + " fixture: owner can deny, approve, exchange once and disconnect", async ({page,request}) => {
  const { email } = await signup(request);
  const origin = "https://nexus.invalid";

  const resource = origin + "/api/mcp";
  const metadata = await request.get("/.well-known/oauth-authorization-server");
  expect(metadata.status()).toBe(200);
  expect(await metadata.json()).toMatchObject({issuer:origin, authorization_response_iss_parameter_supported:true});
  const verifier = opaque();
  const auth = new URLSearchParams({client_id:clientId, state:"return+state", resource,
    response_type:"code", redirect_uri:redirect, scope:"tasks:read",code_challenge_method:"S256",code_challenge:digest(verifier)});
  // Simulate only the TLS terminator headers and external callback. All app routes and SQL execute locally.
  await page.route("**/api/assistant-access*", async route => route.fulfill({response:await route.fetch({
    headers:{...route.request().headers(),origin,"x-forwarded-host":"nexus.invalid"}
  })}));
  await page.route(redirect+"**", route=>route.fulfill({status:200,body:"Received"}));
  await page.goto("/integrations?"+auth);
  await expect(page).toHaveURL(/\/login\?/);
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/password/i).fill(PASSWORD);
  await page.getByRole("button",{name:/sign in/i}).click();
  await expect(page.getByText("Read workspace task IDs and status")).toBeVisible();
  await page.getByRole("button",{name:"Deny",exact:true}).click();
  await page.waitForURL(redirect+"**",{timeout:10000});
  const denial=new URL(page.url()).searchParams;
  expect(denial.get("state")).toBe("return+state");
  expect(denial.get("iss")).toBe(origin);
  expect(denial.get("error")).toBe("access_denied");
  expect(denial.has("code")).toBe(false);
  expect(await guardedSql("SELECT count(*)::int n FROM assistant_grants")).toEqual([{n:0}]);
  await page.goto("/integrations?"+auth);
  const consent = page.waitForResponse(r=>r.request().method()==="POST" && r.url().endsWith("/api/assistant-access"));
  await page.getByRole("button",{name:"Allow",exact:true}).click();
  expect((await consent).status()).toBe(200);
  await page.waitForURL(redirect+"**",{timeout:10000});
  const params=new URL(page.url()).searchParams;
  expect(params.get("state")).toBe("return+state");
  expect(params.get("iss")).toBe(origin);
  const exchange=()=>request.post("/api/mcp-token",{form:{client_id:clientId,grant_type:"authorization_code",
    code:params.get("code")!,code_verifier:verifier,redirect_uri:redirect,resource}});
  const first=await exchange();
  expect(first.status()).toBe(200);
  expect((await first.json()).scope).toBe("tasks:read");
  expect((await exchange()).status()).toBe(400);
  await page.goto("/integrations");
  await page.getByRole("button",{name:"Disconnect",exact:true}).click();
  await expect(page.getByText(provider+" · Disconnected")).toBeVisible();
  expect(await guardedSql("SELECT count(*)::int n FROM assistant_grants")).toEqual([{n:0}]);
});

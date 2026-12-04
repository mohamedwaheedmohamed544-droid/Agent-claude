import { expect, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";

export const PASSWORD = "Nexus-e2e-pass-2026";

/**
 * Signs up through the API. Since WF-1 a new workspace starts with the orchestrator only; most specs exercise the
 * general-purpose starter team, so the fixture makes that explicit choice unless `starter: false`.
 */
export async function signup(request: APIRequestContext, name = "E2E User", opts: { starter?: boolean } = {}) {
  const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
  const res = await request.post("/api/auth/signup", { data: { name, email, password: PASSWORD } });
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json() as { user: { id: string }; workspaceId: string };
  if (opts.starter !== false) expect((await request.post("/api/workforce/starter")).status()).toBe(200);
  return { email, ...body };
}

export async function waitForTask(request: APIRequestContext, taskId: string, until: string[], timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let last: { task: { status: string } } | null = null;
  while (Date.now() < deadline) {
    const r = await request.get(`/api/tasks/${taskId}`);
    expect(r.status()).toBe(200);
    last = await r.json();
    if (until.includes(last!.task.status)) return last as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    await new Promise((res) => setTimeout(res, 700));
  }
  throw new Error(`Task ${taskId} did not reach ${until.join("/")} (last: ${last?.task.status})`);
}

/** Owner invites `email` with `role`; the invitee (signed in as that email) accepts the link. */
export async function inviteAndAccept(owner: APIRequestContext, invitee: APIRequestContext, email: string, role: "admin" | "member" | "viewer") {
  const r = await owner.post("/api/workspaces/members", { data: { email, role } });
  expect(r.status(), await r.text()).toBe(201);
  const token = new URL((await r.json()).link).pathname.split("/").pop()!;
  const a = await invitee.post(`/api/invitations/${token}/accept`);
  expect(a.status(), await a.text()).toBe(200);
}

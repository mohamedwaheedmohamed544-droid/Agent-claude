import { test, expect } from "@playwright/test";
import { signup, waitForTask } from "./helpers";

/**
 * Skills are a backend capability (owner decision): a customer never sees skill tooling, even when their agents use the
 * skills library during a task. Checked through the real HTTP API of the production build as a signed-in owner.
 */
const HIDDEN = /find_skills|load_skill|use_skill|Skills library/;

test("customers never see the skills library, even after an agent used it", async ({ request }) => {
  await signup(request, "Skills Hidden");
  const r = await request.post("/api/chat", { data: { message: "Extract the mandatory requirements from the RFP contract clause [load-skill]" } });
  expect(r.status()).toBe(200);
  const { taskId } = await r.json();
  const detail = await waitForTask(request, taskId, ["completed", "failed"]);
  expect(detail.task.status).toBe("completed");
  expect(JSON.stringify(detail)).not.toMatch(HIDDEN);

  for (const path of ["/api/tools", "/api/agents/documents", "/api/analytics", "/api/audit?limit=500", "/api/office/agents/documents"]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    expect(await res.text(), path).not.toMatch(HIDDEN);
  }
});

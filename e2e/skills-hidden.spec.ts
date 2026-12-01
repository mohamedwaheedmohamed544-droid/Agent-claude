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
  // Everything the platform reports is free of skill tooling. (The answer text itself is written by the model, which is
  // instructed never to name skills; the deterministic test model echoes raw tool results, so it is excluded here.)
  const platformView = { ...detail, task: { ...detail.task, result: null }, steps: detail.steps.map((s: Record<string, unknown>) => ({ ...s, output: null })) };
  expect(JSON.stringify(platformView)).not.toMatch(HIDDEN);
  expect(detail.steps[0].meta.toolCalls).toEqual([]);
  expect(detail.toolExecutions).toEqual([]);

  for (const path of ["/api/tools", "/api/agents/documents", "/api/analytics", "/api/audit?limit=500", "/api/office/agents/documents"]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    expect(JSON.stringify(withoutModelText(await res.json())), path).not.toMatch(HIDDEN);
  }
});

/** Blanks text written by the model (answers and agent messages), keeping every platform-generated field. */
function withoutModelText(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutModelText);
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  const modelMessage = (typeof o.type === "string" && /^message_/.test(o.type)) || ("from" in o && "to" in o && "content" in o);
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, (modelMessage && (k === "summary" || k === "content")) || k === "output" || k === "result" ? null : withoutModelText(x)]));
}

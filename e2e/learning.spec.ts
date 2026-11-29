import { test, expect } from "@playwright/test";
import { signup, waitForTask } from "./helpers";

/**
 * Learning stage 1 through the UI and API: rate a finished task's step with a correction, see that the lesson waits
 * for approval, find it in agent quality, and record owner-only central-learning consent.
 */
test("feedback, lessons, quality and consent", async ({ page }) => {
  await signup(page.request, "Learning Owner");
  const chat = await (await page.request.post("/api/chat", { data: { message: "Research and write a short report on date palm exports" } })).json();
  const detail = await waitForTask(page.request, chat.taskId, ["completed"]);
  const step = (detail.steps as Array<{ id: string; key: string; agent: string; status: string }>).find((s) => s.status === "completed")!;

  await page.goto(`/tasks/${chat.taskId}`);
  const result = page.getByTestId("result-feedback");
  await result.getByRole("button", { name: "Good" }).click();
  await expect(result.getByRole("status")).toContainText("saved");

  const stepFb = page.getByTestId("step-feedback");
  await expect(stepFb).toBeVisible();
  await stepFb.getByRole("button", { name: "Needs work" }).click();
  await stepFb.getByRole("textbox", { name: "Correction" }).fill("Always state export values in SAR and cite the source.");
  await stepFb.getByRole("button", { name: "Send feedback" }).click();
  await expect(stepFb.getByRole("status")).toContainText("waits for approval");

  const q = await (await page.request.get("/api/learning/quality")).json();
  const agentRow = q.agents.find((a: { agent: string }) => a.agent === step.agent) ?? q.agents.find((a: { corrections: number }) => a.corrections > 0);
  expect(agentRow).toMatchObject({ corrections: 1, lessonsPending: 1 });
  expect(q.insights.some((i: { kind: string }) => i.kind === "pending_lessons")).toBe(true);

  const consent = await page.request.post("/api/learning/consent", { data: { enabled: true, scopes: ["quality_signals"] } });
  expect(consent.status(), await consent.text()).toBe(200);
  expect(await consent.json()).toMatchObject({ enabled: true, scopes: ["quality_signals"], transmitting: false });
  await page.goto("/analytics");
  await expect(page.getByText("Agent quality")).toBeVisible();
});

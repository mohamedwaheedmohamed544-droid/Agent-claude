import assert from "node:assert/strict";
import test from "node:test";
import { resolveTemplate, WORKFLOW_TEMPLATES } from "../src/lib/workflows/templates.ts";

const qa = WORKFLOW_TEMPLATES.find(t => t.key === "tender_response").steps.find(s => s.key === "qa");
const agent = (slug, qualified = true, lifecycle = "active", isOrchestrator = false) =>
  ({ slug, lifecycle, isOrchestrator, skills: qualified ? [{ key: "quality_review" }] : [] });

for (const [name, agents, expected] of [
  ["unqualified preferred cannot displace a qualified reviewer", [agent("writing", false), agent("reviewer")], "reviewer"],
  ["unqualified preferred alone leaves QA unresolved", [agent("writing", false)], null],
  ["eligible preferred outranks another qualified reviewer", [agent("reviewer"), agent("writing")], "writing"],
  ["inactive and orchestrator agents cannot perform QA", [agent("writing", true, "archived"), agent("lead", true, "active", true)], null],
]) test(name, () => {
  assert.equal(qa.skill, "quality_review");
  const result = resolveTemplate({ inputs: [], steps: [qa] }, agents);
  assert.equal(result.definition.steps[0].agent, expected);
  assert.deepEqual(result.unresolved, expected ? [] : ["qa"]);
});

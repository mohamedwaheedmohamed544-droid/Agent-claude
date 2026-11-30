/**
 * Capability-aware routing: a request that needs tool calls or structured output is only ever sent to a model that
 * supports it — first choice, same-provider fallbacks and cross-provider fallbacks alike.
 */
import { afterEach, describe, expect, it } from "vitest";
import { route, registry, resetRouterSignals } from "@/lib/ai/router";
import { capabilityGap, modelCapabilities, parseCapabilityOverrides } from "@/lib/ai/capabilities";
import { parseSettings } from "@/lib/settings";
import { makeUser } from "./helpers";

// Test-only models with each capability combination (declared through the operator override).
const ORIGINAL = process.env.NEXUS_MODEL_CAPABILITIES;
const TEST_CAPS = JSON.stringify({
  "mock-model": { tools: true, structured: true },
  "test-both": { tools: true, structured: true },
  "test-tools-only": { tools: true, structured: false },
  "test-structured-only": { tools: false, structured: true },
  "test-neither": { tools: false, structured: false },
});
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.NEXUS_MODEL_CAPABILITIES; else process.env.NEXUS_MODEL_CAPABILITIES = ORIGINAL;
  resetRouterSignals();
});

function settings(ai: Record<string, unknown>) {
  return parseSettings({ ai: { approvedProviders: ["openai", "google"], fallback: "approved_providers", preferredProvider: "openai", ...ai } });
}
async function decide(ai: Record<string, unknown>, needs: { needsTools?: boolean; needsStructured?: boolean }, extra: Record<string, unknown> = {}) {
  const u = await makeUser();
  return route({ workspaceId: u.workspaceId, settings: settings(ai), tier: "standard", ...needs, ...extra });
}
const tiers = (m: string) => ({ fast: m, standard: m, advanced: m });

describe("Capability registry", () => {
  it("records real support per model instead of assuming every model has every capability", () => {
    expect(modelCapabilities("claude-opus-5-5")).toEqual({ tools: true, structured: true });
    expect(modelCapabilities("gpt-5-mini")).toEqual({ tools: true, structured: true });
    expect(modelCapabilities("gemini-2.5-flash")).toEqual({ tools: true, structured: true });
    expect(modelCapabilities("gpt-3.5-turbo")).toEqual({ tools: true, structured: false });
    expect(modelCapabilities("o1-mini")).toEqual({ tools: false, structured: false });
    expect(modelCapabilities("claude-sonnet-4-5")).toEqual({ tools: true, structured: null }); // not on the documented list
    expect(modelCapabilities("some-new-model")).toEqual({ tools: null, structured: null });
    const reg = registry(parseSettings({ ai: { models: { openai: tiers("gpt-3.5-turbo") } } }));
    expect(reg.find((m) => m.provider === "openai")).toMatchObject({ tools: true, structured: false });
  });

  it("treats unknown support as unavailable when the capability is required", () => {
    expect(capabilityGap("some-new-model", {})).toBeNull();
    expect(capabilityGap("some-new-model", { needsTools: true })).toMatch(/tool-call support is unknown/);
    expect(capabilityGap("gpt-3.5-turbo", { needsStructured: true })).toMatch(/does not support structured output/);
  });

  it("lets operators correct entries, and ignores a malformed override", () => {
    process.env.NEXUS_MODEL_CAPABILITIES = JSON.stringify({ "some-new-model": { tools: true, structured: true } });
    expect(modelCapabilities("some-new-model")).toEqual({ tools: true, structured: true });
    process.env.NEXUS_MODEL_CAPABILITIES = "{not json";
    expect(modelCapabilities("some-new-model")).toEqual({ tools: null, structured: null });
  });
});

describe("Routing by capability", () => {
  it("keeps existing routing when no capability is required", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    const d = await decide({ models: { openai: tiers("test-neither"), google: tiers("test-both") } }, {});
    expect(d.candidates[0]).toMatchObject({ provider: "openai", model: "test-neither" }); // preferred provider still first
  });

  it("needsTools: skips models without tool support, including the preferred one, and records why", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    const d = await decide({ models: { openai: tiers("test-structured-only"), google: tiers("test-tools-only") } }, { needsTools: true });
    expect(d.candidates.map((c) => c.model)).toEqual(["test-tools-only"]);
    expect(d.excluded.find((e) => e.provider === "openai")!.reason).toMatch(/does not support tool calls/);
  });

  it("needsStructured: picks only structured-capable models", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    const d = await decide({ models: { openai: tiers("test-tools-only"), google: tiers("test-structured-only") } }, { needsStructured: true });
    expect(d.candidates.map((c) => c.model)).toEqual(["test-structured-only"]);
  });

  it("both requirements: only a model with both is eligible", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    const d = await decide({ models: { openai: tiers("test-tools-only"), google: tiers("test-both") } }, { needsTools: true, needsStructured: true });
    expect(d.candidates.map((c) => `${c.provider}/${c.model}`)).toEqual(["google/test-both"]);
  });

  it("uses another tier of the same provider when the tier's model lacks the capability", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    const d = await decide({ approvedProviders: ["openai"], models: { openai: { fast: "test-both", standard: "test-neither", advanced: "test-tools-only" } } }, { needsTools: true });
    expect(d.candidates[0].model).toBe("test-tools-only");
    expect(d.candidates[0].reason).toMatch(/test-neither does not support tool calls, using test-tools-only/);
    expect(d.candidates.every((c) => c.model !== "test-neither")).toBe(true);
  });

  it("fallback candidates also respect capabilities", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    const d = await decide({ models: { openai: { fast: "test-neither", standard: "test-both", advanced: "test-neither" }, google: tiers("test-structured-only") } }, { needsTools: true });
    expect(d.candidates.map((c) => c.model)).toEqual(["test-both"]); // no incapable same-provider or cross-provider fallback
  });

  it("refuses clearly when no approved model can serve the request", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    await expect(decide({ models: { openai: tiers("test-structured-only"), google: tiers("test-neither") } }, { needsTools: true }))
      .rejects.toMatchObject({ status: 422, code: "no_capable_model" });
  });

  it("refuses an agent pinned to a model that lacks the capability instead of silently switching", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    await expect(decide({ models: { openai: tiers("test-both") } }, { needsTools: true }, { agentProvider: "openai", agentModel: "test-structured-only" }))
      .rejects.toMatchObject({ status: 422, code: "model_capability_missing" });
  });

  it("never routes tool or structured work to a model of unknown capability", async () => {
    const d = await decide({ models: { openai: tiers("some-new-model"), google: tiers("gemini-2.5-flash") } }, { needsTools: true, needsStructured: true });
    expect(d.candidates.map((c) => c.model)).toEqual(["gemini-2.5-flash"]);
    const plain = await decide({ models: { openai: tiers("some-new-model"), google: tiers("gemini-2.5-flash") } }, {});
    expect(plain.candidates[0].model).toBe("some-new-model");
  });
});

describe("Explicit agent model pins are never substituted", () => {
  const anthropicToo = (models: Record<string, unknown>) => ({ approvedProviders: ["anthropic", "openai", "google"], models });

  it("explicit provider + model lacking tools → 422 model_capability_missing", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    await expect(decide({ models: { openai: tiers("test-both") } }, { needsTools: true }, { agentProvider: "openai", agentModel: "test-structured-only" }))
      .rejects.toMatchObject({ status: 422, code: "model_capability_missing" });
  });

  it("model-only pin (legacy: Anthropic) lacking tools → 422, not a silent switch to another Claude tier", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    // The Anthropic tier models (mock-model) are capable, so substitution would have been possible.
    await expect(decide(anthropicToo({}), { needsTools: true }, { agentModel: "test-structured-only" }))
      .rejects.toMatchObject({ status: 422, code: "model_capability_missing" });
    await expect(decide(anthropicToo({}), { needsTools: true }, { agentProvider: "auto", agentModel: "test-structured-only" }))
      .rejects.toMatchObject({ status: 422, code: "model_capability_missing" });
  });

  it("pinned model lacking structured output → 422", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    await expect(decide(anthropicToo({}), { needsStructured: true }, { agentModel: "test-tools-only" }))
      .rejects.toMatchObject({ status: 422, code: "model_capability_missing" });
    await expect(decide(anthropicToo({}), { needsStructured: true }, { agentModel: "claude-sonnet-4-5" })) // structured support unknown
      .rejects.toMatchObject({ status: 422, code: "model_capability_missing" });
  });

  it("pinned model with every required capability is used as chosen", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    const legacy = await decide({ ...anthropicToo({}), preferredProvider: "anthropic" }, { needsTools: true, needsStructured: true }, { agentModel: "test-both" });
    expect(legacy.candidates[0]).toMatchObject({ provider: "anthropic", model: "test-both" });
    const explicit = await decide({ models: { openai: tiers("test-neither") } }, { needsTools: true }, { agentProvider: "openai", agentModel: "test-tools-only" });
    expect(explicit.candidates[0]).toMatchObject({ provider: "openai", model: "test-tools-only" });
  });

  it("a model-only pin does not apply when Anthropic is not allowed for the request (unchanged behaviour)", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    const d = await decide({ models: { openai: tiers("test-both") } }, { needsTools: true }, { agentModel: "test-structured-only" });
    expect(d.candidates[0]).toMatchObject({ provider: "openai", model: "test-both" });
  });

  it("without a pin, tier substitution still works", async () => {
    process.env.NEXUS_MODEL_CAPABILITIES = TEST_CAPS;
    const d = await decide({ approvedProviders: ["openai"], models: { openai: { fast: "test-both", standard: "test-neither", advanced: "test-tools-only" } } }, { needsTools: true });
    expect(d.candidates[0].model).toBe("test-tools-only");
  });
});

describe("Capability override validation", () => {
  it("rejects empty, whitespace-only and malformed prefixes, so they cannot grant capabilities to every model", () => {
    for (const bad of ["", " ", "   ", "\t", "*", "a", "ab", " gpt-x", "gpt x", "model?", "-leading-dash", "x".repeat(101)]) {
      const r = parseCapabilityOverrides(JSON.stringify({ [bad]: { tools: true, structured: true } }));
      expect(r.entries, JSON.stringify(bad)).toEqual([]);
      expect(r.rejected).toBe(1);
      process.env.NEXUS_MODEL_CAPABILITIES = JSON.stringify({ [bad]: { tools: true, structured: true } });
      expect(modelCapabilities("some-new-model")).toEqual({ tools: null, structured: null });
    }
  });

  it("rejects invalid capability objects and keeps valid entries alongside them", () => {
    const r = parseCapabilityOverrides(JSON.stringify({
      "good-model": { tools: true },
      "bad-value": { tools: "yes" },
      "bad-key": { tools: true, admin: true },
      "empty-object": {},
      "not-object": true,
      "array-value": [true],
      "null-value": null,
    }));
    expect(r.entries).toEqual([["good-model", { tools: true, structured: null }]]);
    expect(r.rejected).toBe(6);
    expect(parseCapabilityOverrides("[1,2]")).toEqual({ entries: [], rejected: 1 });
    expect(parseCapabilityOverrides("{not json")).toEqual({ entries: [], rejected: 1 });
  });

  it("malformed JSON leaves unknown models unknown and built-in entries intact", () => {
    process.env.NEXUS_MODEL_CAPABILITIES = "{not json";
    expect(modelCapabilities("some-new-model")).toEqual({ tools: null, structured: null });
    expect(modelCapabilities("gpt-5-mini")).toEqual({ tools: true, structured: true });
  });

  it("applies a valid model-specific override", () => {
    process.env.NEXUS_MODEL_CAPABILITIES = JSON.stringify({ "acme-llm-2": { tools: true, structured: false } });
    expect(modelCapabilities("acme-llm-2-0515")).toEqual({ tools: true, structured: false });
    expect(modelCapabilities("acme-llm-3")).toEqual({ tools: null, structured: null });
  });

  it("a valid specific prefix overrides a broader built-in family rule (longest prefix wins)", () => {
    expect(modelCapabilities("claude-sonnet-4-6")).toEqual({ tools: true, structured: null }); // built-in "claude-" family
    process.env.NEXUS_MODEL_CAPABILITIES = JSON.stringify({ "claude-sonnet-4-6": { tools: true, structured: true } });
    expect(modelCapabilities("claude-sonnet-4-6")).toEqual({ tools: true, structured: true });
    expect(modelCapabilities("claude-sonnet-4-5")).toEqual({ tools: true, structured: null }); // unaffected
  });
});

/**
 * UX-1 / UX-2: suggested prompts and workflow templates follow the workforce a workspace ACTUALLY has
 * (active agents → roles → capabilities), never its industry. Pure parts are parameterized over the registry;
 * the database part runs the real path: answers → proposal → approval → active capabilities.
 */
import { describe, expect, it } from "vitest";
import { CAPABILITIES } from "@/lib/capabilities/registry";
import { PROMPTS, MAX_PROMPTS, selectPrompts } from "@/lib/capabilities/prompts";
import { activeCapabilities, capabilitiesForRoles, rolesOfAgents } from "@/lib/capabilities/workspace";
import { ROLES } from "@/lib/onboarding/catalog";
import { approveAndGenerate, createProposal, saveQuickAnswers } from "@/lib/onboarding/store";
import { listTemplates } from "@/lib/workflows/store";
import { WORKFLOW_TEMPLATES } from "@/lib/workflows/templates";
import { createT } from "@/i18n";
import { makeUser } from "./helpers";
import { quickAnswers } from "./onboarding-fixtures";

const CAP_KEYS = new Set(CAPABILITIES.map((c) => c.key));

describe("prompt catalogue", () => {
  it("references only registry capabilities and has EN and AR text for every prompt", () => {
    for (const p of PROMPTS) {
      for (const c of p.capabilities) expect(CAP_KEYS.has(c), `${p.id}: ${c}`).toBe(true);
      for (const locale of ["en", "ar"] as const) {
        const t = createT(locale);
        for (const part of ["title", "text"]) expect(t(`chat.prompt.${p.id}.${part}`), `${locale} ${p.id}.${part}`).not.toBe(`chat.prompt.${p.id}.${part}`);
      }
    }
    expect(PROMPTS.filter((p) => !p.capabilities.length).length).toBeGreaterThanOrEqual(MAX_PROMPTS - 1);
  });

  it.each(CAPABILITIES.map((c) => c.key))("a workspace whose only capability is %s never sees an unrelated capability prompt", (k) => {
    const shown = selectPrompts([k]);
    expect(shown).toHaveLength(MAX_PROMPTS);
    for (const p of shown) expect(p.capabilities.length === 0 || p.capabilities.includes(k)).toBe(true);
  });

  it("unknown capabilities (null) → neutral prompts only", () => {
    for (const p of selectPrompts(null)) expect(p.capabilities).toHaveLength(0);
  });

  it("the starter workforce keeps exactly the four prompts it had before", () => {
    const starterRoles = rolesOfAgents(["research", "business_development", "documents", "writing", "analytics", "operations", "marketing"], []);
    const caps = capabilitiesForRoles([...starterRoles.values()].flat());
    expect(selectPrompts(caps).map((p) => p.id)).toEqual(["research", "kpi", "rfp", "leads"]);
  });
});

describe("active agents → roles → capabilities (pure)", () => {
  it("blueprint roles win; starter slugs map through `reuse`; inactive agents count for nothing", () => {
    const m = rolesOfAgents(["documents", "noura-1"], [{ slug: "documents", roleKey: "proposal_specialist" }, { slug: "noura-1", roleKey: "hr_coordinator" }, { slug: "gone", roleKey: "bd_specialist" }]);
    expect(m.get("documents")).toEqual(["proposal_specialist"]);
    expect(m.get("noura-1")).toEqual(["hr_coordinator"]);
    expect(m.has("gone")).toBe(false);
  });

  /**
   * Coverage gap (review finding 2), kept explicit: these roles exist in the catalogue but no quick-sign-up
   * capability can staff them (they are reachable only through the full questionnaire's objectives and approvals).
   * The test fails when a new unreachable role appears AND when one of these becomes reachable, so this list and
   * docs/personalization/CAPABILITY_COVERAGE_MODEL.md stay accurate.
   */
  const KNOWN_UNREACHABLE_ROLES = ["marketing_strategist", "quality_reviewer"];
  it.each(ROLES.map((r) => r.key))("role %s: capability coverage matches the documented model", (r) => {
    const caps = capabilitiesForRoles([r]);
    if (KNOWN_UNREACHABLE_ROLES.includes(r)) expect(caps, `${r} is now reachable: update the coverage model`).toEqual([]);
    else expect(caps.length, `${r} is unreachable: add a capability or document the gap`).toBeGreaterThan(0);
    for (const c of caps) expect(CAPABILITIES.find((x) => x.key === c)!.roles).toContain(r);
  });
});

describe("workflow template order", () => {
  it("never hides a template; relevant templates first; stable otherwise", () => {
    for (const caps of [[], ["people_ops"], ["sales"], ["marketing", "reports"], CAPABILITIES.map((c) => c.key)]) {
      const list = listTemplates(caps);
      expect(list.map((t) => t.key).sort()).toEqual(WORKFLOW_TEMPLATES.map((t) => t.key).sort());
      const firstIrrelevant = list.findIndex((t) => !t.relevant);
      if (firstIrrelevant >= 0) expect(list.slice(firstIrrelevant).every((t) => !t.relevant)).toBe(true);
    }
    // No matching capability: general usefulness first, tenders not first.
    expect(listTemplates([])[0].key).toBe("weekly_kpi");
    expect(listTemplates([]).at(-1)!.key).toBe("tender_response");
    // Every template relevant (e.g. the starter workforce): catalogue order is kept.
    expect(listTemplates(CAPABILITIES.map((c) => c.key)).map((t) => t.key)).toEqual(WORKFLOW_TEMPLATES.map((t) => t.key));
    expect(listTemplates(["marketing"])[0].key).toBe("content_calendar");
    expect(listTemplates(["people_ops"])[0].key).not.toBe("tender_response");
  });

  it("every template's capabilities exist in the registry", () => {
    for (const t of WORKFLOW_TEMPLATES) for (const c of t.capabilities) expect(CAP_KEYS.has(c), `${t.key}: ${c}`).toBe(true);
  });
});

describe("end to end in the database: answers → approved workforce → capabilities → prompts", () => {
  it("an HR-only workforce yields HR capabilities, HR and neutral prompts, and no tender-first templates; workspaces stay isolated", async () => {
    const hr = await makeUser("Caps HR");
    await saveQuickAnswers({ workspaceId: hr.workspaceId, userId: hr.userId, role: "owner", data: quickAnswers({ industry: "agency", help: ["people_ops"], email: "none" }) });
    const v1 = await createProposal({ workspaceId: hr.workspaceId, userId: hr.userId, role: "owner" });
    await approveAndGenerate({ workspaceId: hr.workspaceId, userId: hr.userId, role: "owner", id: v1.id, hash: v1.hash });
    const caps = await activeCapabilities(hr.workspaceId);
    expect(caps.capabilities).toContain("people_ops");
    for (const k of ["sales", "proposals", "marketing"]) expect(caps.capabilities).not.toContain(k);
    const prompts = selectPrompts(caps.capabilities).map((p) => p.id);
    expect(prompts[0]).toBe("people");
    for (const k of ["rfp", "leads"]) expect(prompts).not.toContain(k);
    expect(listTemplates(caps.capabilities)[0].key).not.toBe("tender_response");

    // A second workspace's workforce never leaks into the first.
    const other = await makeUser("Caps Other");
    await saveQuickAnswers({ workspaceId: other.workspaceId, userId: other.userId, role: "owner", data: quickAnswers({ industry: "consulting", help: ["proposals"], email: "none" }) });
    const v2 = await createProposal({ workspaceId: other.workspaceId, userId: other.userId, role: "owner" });
    await approveAndGenerate({ workspaceId: other.workspaceId, userId: other.userId, role: "owner", id: v2.id, hash: v2.hash });
    expect((await activeCapabilities(other.workspaceId)).capabilities).toContain("proposals");
    expect((await activeCapabilities(hr.workspaceId)).capabilities).not.toContain("proposals");
  });

  it("reading capabilities does not seed or change a workspace", async () => {
    const u = await makeUser("Caps Fresh");
    expect(await activeCapabilities(u.workspaceId)).toEqual({ capabilities: [], agents: [] });
    expect(await activeCapabilities(u.workspaceId)).toEqual({ capabilities: [], agents: [] });
  });
});

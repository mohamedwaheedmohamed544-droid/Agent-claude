/**
 * UX-1 / UX-2: suggested prompts and workflow templates follow the workforce a workspace ACTUALLY has
 * (active agents → roles → capabilities), never its industry. Pure parts are parameterized over the registry;
 * the database part runs the real path: answers → proposal → approval → active capabilities.
 */
import { describe, expect, it } from "vitest";
import { CAPABILITIES } from "@/lib/capabilities/registry";
import { PROMPTS, MAX_PROMPTS, selectPrompts } from "@/lib/capabilities/prompts";
import { activeCapabilities, capabilitiesForRoles, latestRoleBySlug, resolveAgent } from "@/lib/capabilities/workspace";
import { createAgent, deleteAgent, setLifecycle, updateAgent } from "@/lib/agents/registry";
import { defaultConfig } from "@/lib/agents/catalog";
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
    const none = new Map<string, string>();
    const caps = [...new Set(["research", "business_development", "documents", "writing", "analytics", "operations", "marketing"]
      .flatMap((slug) => resolveAgent({ slug, seeded: true, templateKey: null, declared: null }, none).capabilities))];
    expect(selectPrompts(caps).map((p) => p.id)).toEqual(["research", "kpi", "rfp", "leads"]);
  });
});

describe("active agents → roles → capabilities (pure)", () => {
  it("one source per agent, in order: declared > template > newest blueprint > seed > none", () => {
    const map = new Map([["a", "bd_specialist"]]);
    const declared = { role: "hr_coordinator", capabilities: [] };
    expect(resolveAgent({ slug: "a", seeded: true, templateKey: "research_analyst", declared }, map)).toMatchObject({ source: "declared", roles: ["hr_coordinator"] });
    expect(resolveAgent({ slug: "a", seeded: true, templateKey: "research_analyst", declared: null }, map)).toMatchObject({ source: "template", roles: ["research_analyst"] });
    expect(resolveAgent({ slug: "a", seeded: true, templateKey: null, declared: null }, map)).toMatchObject({ source: "blueprint", roles: ["bd_specialist"] });
    expect(resolveAgent({ slug: "research", seeded: true, templateKey: null, declared: null }, map)).toMatchObject({ source: "seed", roles: ["research_analyst"] });
    // A manually created agent that happens to have a starter-like slug is NOT treated as a seeded agent.
    expect(resolveAgent({ slug: "research", seeded: false, templateKey: null, declared: null }, map)).toMatchObject({ source: "none", capabilities: [] });
    // Invalid declared values are ignored, never trusted.
    expect(resolveAgent({ slug: "x", seeded: false, templateKey: null, declared: { role: "made_up", capabilities: ["nope"] } }, map).source).toBe("none");
    // Declared capabilities without a role are allowed (validated keys only).
    expect(resolveAgent({ slug: "x", seeded: false, templateKey: null, declared: { role: null, capabilities: ["finance", "nope"] } }, map)).toMatchObject({ source: "declared", capabilities: ["finance"] });
  });

  it("the newest blueprint mapping per slug wins; older mappings never add roles (no union of history)", () => {
    const m = latestRoleBySlug([
      [{ slug: "noura", roleKey: "support_specialist" }],                                             // v3 (newest)
      [{ slug: "noura", roleKey: "hr_coordinator" }, { slug: "sami", roleKey: "data_analyst" }],     // v2
      [{ slug: "noura", roleKey: "bd_specialist" }],                                                  // v1
    ]);
    expect(m.get("noura")).toBe("support_specialist");
    expect(m.get("sami")).toBe("data_analyst");
    expect(resolveAgent({ slug: "noura", seeded: false, templateKey: null, declared: null }, m).roles).toEqual(["support_specialist"]);
  });

  /**
   * Coverage gap (review finding 2), kept explicit: these roles exist in the catalogue but no quick-sign-up
   * capability can staff them (they are reachable only through the full questionnaire's objectives and approvals).
   * The test fails when a new unreachable role appears AND when one of these becomes reachable, so this list and
   * docs/personalization/CAPABILITY_COVERAGE_MODEL.md stay accurate.
   */
  const KNOWN_UNREACHABLE_ROLES: string[] = []; // marketing_strategist and quality_reviewer became reachable with C-1/C-2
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
    const hr = await makeUser("Caps HR", { starter: false });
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
    const other = await makeUser("Caps Other", { starter: false });
    await saveQuickAnswers({ workspaceId: other.workspaceId, userId: other.userId, role: "owner", data: quickAnswers({ industry: "consulting", help: ["proposals"], email: "none" }) });
    const v2 = await createProposal({ workspaceId: other.workspaceId, userId: other.userId, role: "owner" });
    await approveAndGenerate({ workspaceId: other.workspaceId, userId: other.userId, role: "owner", id: v2.id, hash: v2.hash });
    expect((await activeCapabilities(other.workspaceId)).capabilities).toContain("proposals");
    expect((await activeCapabilities(hr.workspaceId)).capabilities).not.toContain("proposals");
  });

  it("reading capabilities does not seed or change a workspace", async () => {
    const u = await makeUser("Caps Fresh", { starter: false });
    const a = await activeCapabilities(u.workspaceId);
    expect(a).toMatchObject({ workspaceId: u.workspaceId, capabilities: [], agents: [] });
    expect(await activeCapabilities(u.workspaceId)).toEqual(a);
  });
});

describe("regressions for review QA-13 / QA-14 / QA-16 (database)", () => {
  async function approved(name: string, help: string[]) {
    const u = await makeUser(name, { starter: false });
    await saveQuickAnswers({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", data: quickAnswers({ industry: "agency", help, email: "none" }) });
    const v = await createProposal({ workspaceId: u.workspaceId, userId: u.userId, role: "owner" });
    await approveAndGenerate({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: v.id, hash: v.hash });
    return u;
  }

  it("blueprint agents carry their role on the agent itself (source = declared)", async () => {
    const u = await approved("Caps Declared", ["people_ops"]);
    const caps = await activeCapabilities(u.workspaceId);
    const hr = caps.agents.find((a) => a.roles.includes("hr_coordinator"))!;
    expect(hr.source).toBe("declared");
  });

  it("repeated blueprint applications: only the current workforce counts, superseded mappings do not leak", async () => {
    const u = await approved("Caps Repeated", ["people_ops"]);
    expect((await activeCapabilities(u.workspaceId)).capabilities).toContain("people_ops");
    await saveQuickAnswers({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", data: quickAnswers({ industry: "agency", help: ["support"], email: "none" }) });
    const v2 = await createProposal({ workspaceId: u.workspaceId, userId: u.userId, role: "owner" });
    await approveAndGenerate({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: v2.id, hash: v2.hash });
    const after = await activeCapabilities(u.workspaceId);
    expect(after.capabilities).toContain("support");
    expect(after.capabilities).not.toContain("people_ops"); // the v1 HR agent was replaced by the approved v2
  });

  it("an admin changes an agent's role: the declared role wins over the blueprint that created it", async () => {
    const u = await approved("Caps Role Change", ["people_ops"]);
    const hr = (await activeCapabilities(u.workspaceId)).agents.find((a) => a.roles.includes("hr_coordinator"))!;
    await updateAgent(u.workspaceId, u.userId, hr.slug, { workforce: { role: "support_specialist", capabilities: [] } }, "Now handles support");
    const caps = await activeCapabilities(u.workspaceId);
    expect(caps.agents.find((a) => a.slug === hr.slug)).toMatchObject({ source: "declared", roles: ["support_specialist"] });
    expect(caps.capabilities).toContain("support");
    expect(caps.capabilities).not.toContain("people_ops");
  });

  it("manual and imported agents take part through validated metadata; invalid metadata is rejected", async () => {
    const u = await makeUser("Caps Manual", { starter: false });
    const manual = await createAgent(u.workspaceId, u.userId, { ...defaultConfig({ nameAr: "مالي", nameEn: "Ledger Helper" }), workforce: { role: null, capabilities: ["finance"] } });
    const imported = await createAgent(u.workspaceId, u.userId, defaultConfig({ nameAr: "دعم", nameEn: "Help Desk" }), { templateKey: "customer_support_specialist" });
    const plain = await createAgent(u.workspaceId, u.userId, defaultConfig({ nameAr: "عام", nameEn: "General Helper" }));
    const caps = await activeCapabilities(u.workspaceId);
    expect(caps.agents.find((a) => a.slug === manual.slug)).toMatchObject({ source: "declared", capabilities: ["finance"] });
    expect(caps.agents.find((a) => a.slug === imported.slug)).toMatchObject({ source: "template", roles: ["support_specialist"] });
    expect(caps.agents.find((a) => a.slug === plain.slug)).toMatchObject({ source: "none", capabilities: [] });
    await expect(createAgent(u.workspaceId, u.userId, { ...defaultConfig({ nameAr: "س", nameEn: "Bad Meta" }), workforce: { role: "ceo_of_everything", capabilities: [] } })).rejects.toThrow();
    await expect(createAgent(u.workspaceId, u.userId, { ...defaultConfig({ nameAr: "س", nameEn: "Bad Caps" }), workforce: { role: null, capabilities: ["teleportation"] } })).rejects.toThrow();
  });

  it("slug reuse cannot happen, so a deleted agent's blueprint mapping never attaches to a new agent", async () => {
    const u = await approved("Caps Slug", ["people_ops"]);
    const hr = (await activeCapabilities(u.workspaceId)).agents.find((a) => a.roles.includes("hr_coordinator"))!;
    await setLifecycle(u.workspaceId, u.userId, hr.slug, "archive", { force: true });
    await deleteAgent(u.workspaceId, u.userId, hr.slug, hr.slug);
    const again = await createAgent(u.workspaceId, u.userId, defaultConfig({ nameAr: hr.nameAr, nameEn: hr.name }));
    expect(again.slug).not.toBe(hr.slug);
    const caps = await activeCapabilities(u.workspaceId);
    expect(caps.agents.find((a) => a.slug === again.slug)).toMatchObject({ source: "none" });
    expect(caps.capabilities).not.toContain("people_ops");
  });

  it("refresh contract: the revision changes on create, edit, deactivation and approval, and differs per workspace", async () => {
    const u = await makeUser("Caps Revision", { starter: false });
    const r0 = (await activeCapabilities(u.workspaceId)).revision;
    const ag = await createAgent(u.workspaceId, u.userId, { ...defaultConfig({ nameAr: "م", nameEn: "Rev Agent" }), workforce: { role: null, capabilities: ["finance"] } });
    const r1 = (await activeCapabilities(u.workspaceId)).revision;
    await updateAgent(u.workspaceId, u.userId, ag.slug, { workforce: { role: null, capabilities: ["support"] } }, "edit");
    const r2 = (await activeCapabilities(u.workspaceId)).revision;
    await setLifecycle(u.workspaceId, u.userId, ag.slug, "deactivate", { force: true });
    const r3 = (await activeCapabilities(u.workspaceId)).revision;
    expect(new Set([r0, r1, r2, r3]).size).toBe(4);
    expect((await activeCapabilities(u.workspaceId)).revision).toBe(r3); // stable when nothing changes
    const other = await makeUser("Caps Revision Other", { starter: false });
    expect((await activeCapabilities(other.workspaceId)).revision).not.toBe(r0); // same (empty) workforce, different workspace
  });
});


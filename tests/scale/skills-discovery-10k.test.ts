/**
 * NSIP phase 9 — scale check: discovery and the owner's library listing with 10,000 global skills (plus workspace
 * skills of other tenants). Runs against its own database (see vitest.scale.config.mts); never part of `npm test`.
 *
 * It measures, it does not guess: latencies are printed and asserted against budgets with wide margins, relevance is
 * checked (a specific skill must still win among 10k distractors), and the query plan must use the full-text index.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { syncCatalog } from "@/lib/agents/registry";
import { discoverSkills, clearPerformanceSignals, type DiscoveringAgent } from "@/lib/skills/discovery";
import { activateVersion, createSkill, listLibrary, setSkillAvailability, type Actor } from "@/lib/skills/library";
import { makeUser } from "../helpers";

const N_GLOBAL = 10_000;
const N_TENANT = 2_000;
const owner: Actor = { label: "admin-panel", reason: "Phase 9 scale check" };
const agent: DiscoveringAgent = {
  slug: "tester", isOrchestrator: false, permissions: { dataClearance: "confidential" }, skills: [],
  allowedTools: ["web_search", "fetch_url", "knowledge_search", "memory_search", "read_file", "list_files", "analyze_spreadsheet", "create_document", "create_spreadsheet", "draft_email"],
};

// A business vocabulary, so that common words match thousands of skills (the realistic worst case for ranking).
const WORDS = `account audit budget campaign contract customer dashboard data deal design document email employee energy
  finance forecast grant hiring invoice legal market meeting onboarding payroll pipeline policy pricing procurement product
  project proposal quality report research retail risk sales schedule security service strategy supplier support survey
  tax tender training travel vendor warehouse compliance analysis planning review summary template letter memo brief
  logistics inventory shipping payment refund claim insurance property lease tenant maintenance safety incident health
  clinic patient school student course exam event venue catering marketing brand social content video podcast website
  seo advertising partner investor board governance regulation license permit customs export import bank loan credit
  cash treasury asset portfolio valuation merger acquisition hr benefits performance appraisal recruitment interview`
  .split(/\s+/).filter(Boolean);

function pct(xs: number[], p: number) { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; }

let ws: { workspaceId: string; userId: string };
let target: string;

beforeAll(async () => {
  await syncCatalog();
  ws = await makeUser("Scale");
  const domains = (await query<{ id: string }>("SELECT id FROM skill_domains")).map((d) => d.id);
  // Bulk seed (deterministic): active, available global skills, then workspace skills owned by 20 other tenants.
  await query("SELECT setseed(0.42)");
  await query(
    `INSERT INTO skills(workspace_id, key, name, name_ar, description, category, instructions, required_tools, summary, keywords, lifecycle, enabled, availability, domain_id)
     SELECT NULL, 'scale_' || g,
            initcap(w[1 + (g * 7) % n] || ' ' || w[1 + (g * 13) % n] || ' ' || w[1 + (g * 29) % n]), 'مهارة ' || g,
            w[1 + (g * 31) % n] || ' ' || w[1 + (g * 37) % n] || ' ' || w[1 + (g * 41) % n], 'general',
            'Follow the method.', '{}',
            'Helps with ' || w[1 + (g * 3) % n] || ' ' || w[1 + (g * 5) % n] || ' and ' || w[1 + (g * 11) % n] || ' ' || w[1 + (g * 17) % n] || ' work for teams.',
            ARRAY[w[1 + (g * 19) % n], w[1 + (g * 23) % n], w[1 + (g * 43) % n]], 'active', true, 'all', ($3::uuid[])[1 + g % cardinality($3::uuid[])]
       FROM generate_series(1, $1::int) g, (SELECT $2::text[] AS w, cardinality($2::text[]) AS n) v`,
    [N_GLOBAL, WORDS, domains]);
  const tenants = [];
  for (let i = 0; i < 20; i++) tenants.push((await makeUser(`Scale tenant ${i}`)).workspaceId);
  await query(
    `INSERT INTO skills(workspace_id, key, name, name_ar, description, category, instructions, required_tools, summary, keywords, lifecycle, enabled)
     SELECT ($3::uuid[])[1 + g % 20], 'tenant_' || g, initcap(w[1 + (g * 7) % n] || ' ' || w[1 + (g * 13) % n]), 'مهارة ' || g, '', 'custom',
            'Tenant method.', '{}', 'Tenant skill for ' || w[1 + (g * 3) % n] || ' ' || w[1 + (g * 5) % n] || ' work.', ARRAY[w[1 + (g * 19) % n]], 'active', true
       FROM generate_series(1, $1::int) g, (SELECT $2::text[] AS w, cardinality($2::text[]) AS n) v`,
    [N_TENANT, WORDS, tenants]);
  await query("ANALYZE skills");

  // One specific skill that must still be found among the distractors.
  target = "scale_target_hajj";
  await createSkill({ scope: null, key: target, content: {
    name: "Hajj logistics planning", nameAr: "تخطيط لوجستيات الحج",
    summary: "Plans pilgrim transport, accommodation and crowd flow for Hajj and Umrah operators.",
    keywords: ["hajj", "umrah", "pilgrims", "crowd flow", "حج", "عمرة"], domainKey: "project_operations",
    instructions: "Plan transport, accommodation and crowd flow." } }, owner);
  await setSkillAvailability({ scope: null, key: target, availability: "all" }, owner);
  await activateVersion({ scope: null, key: target, version: 1 }, owner);
  clearPerformanceSignals();
});

describe(`discovery with ${N_GLOBAL.toLocaleString()} global skills`, () => {
  it("seeded the library", async () => {
    const n = await queryOne<{ g: number; t: number }>("SELECT count(*) FILTER (WHERE workspace_id IS NULL)::int AS g, count(*) FILTER (WHERE workspace_id IS NOT NULL)::int AS t FROM skills");
    expect(n!.g).toBeGreaterThanOrEqual(N_GLOBAL);
    expect(n!.t).toBeGreaterThanOrEqual(N_TENANT);
  });

  it("stays fast for specific, broad and worst-case requests", async () => {
    const requests = [
      "Plan the transport and crowd flow for our Hajj pilgrims",
      "Prepare the quarterly sales forecast and pipeline report for the board",
      "Draft a supplier contract review and procurement risk summary",
      "Summarise the customer survey results",
      "Write the onboarding training plan for new employees",
      "Audit the invoice and payment records for tax compliance",
      // Worst case: many very common words, each matching thousands of skills.
      "report review summary analysis planning strategy data customer project sales finance market",
      "خطة تسويق للحملة القادمة",
    ];
    for (const text of requests) await discoverSkills({ workspaceId: ws.workspaceId, agent, text }); // warm-up
    const times: number[] = [];
    for (let round = 0; round < 5; round++) {
      for (const text of requests) {
        const t0 = performance.now();
        await discoverSkills({ workspaceId: ws.workspaceId, agent, text });
        times.push(performance.now() - t0);
      }
    }
    const p50 = pct(times, 50), p95 = pct(times, 95), max = Math.max(...times);
    console.log(`[scale] discovery over ${N_GLOBAL + N_TENANT} skills: n=${times.length} p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms`);
    expect(p95).toBeLessThan(400);
  });

  it("still ranks the specific skill first, and never returns another tenant's skill", async () => {
    const r = await discoverSkills({ workspaceId: ws.workspaceId, agent, text: "Plan the transport and crowd flow for our Hajj pilgrims" });
    expect(r.skills[0]?.key).toBe(target);
    const broad = await discoverSkills({ workspaceId: ws.workspaceId, agent, text: "Tenant skill for report review work", minScore: 0, limit: 50 });
    expect(broad.skills.some((s) => s.key.startsWith("tenant_"))).toBe(false);
    expect(broad.skills.length).toBeLessThanOrEqual(50);
  });

  it("the candidate query uses the full-text index", async () => {
    const plan = (await query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT s.key FROM skills s WHERE s.lifecycle='active' AND s.enabled AND (s.workspace_id IS NULL OR s.workspace_id=$1)
         AND s.tsv @@ to_tsquery('simple', 'hajj:* | pilgrim:*')`, [ws.workspaceId])).map((r) => r["QUERY PLAN"]).join("\n");
    expect(plan).toMatch(/skills_tsv_idx/);
  });
});

describe("the owner's library listing at scale", () => {
  it("searches, filters and paginates quickly", async () => {
    const times: number[] = [];
    for (const q of [undefined, "report", "hajj", "تخطيط"]) {
      for (const page of [1, 5]) {
        const t0 = performance.now();
        const r = await listLibrary({ scope: null, q, page, pageSize: 50 });
        times.push(performance.now() - t0);
        expect(r.items.length).toBeLessThanOrEqual(50);
      }
    }
    const p95 = pct(times, 95);
    console.log(`[scale] library listing: n=${times.length} p50=${pct(times, 50).toFixed(1)}ms p95=${p95.toFixed(1)}ms`);
    expect(p95).toBeLessThan(800);
  });
});

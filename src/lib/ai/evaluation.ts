/**
 * Model evaluation harness (Blueprint §8.5). Runs a fixed, synthetic dataset — no customer data — through each
 * approved provider's model with fallback disabled, and scores structured-output validity, instruction adherence,
 * tool-use reliability and task completion, with latency and cost per case. Results feed the router's quality
 * signal, so "quality" and "balanced" routing reflect measured behaviour, not price alone.
 */
import { query, queryOne } from "../db";
import { getPlatformAiPolicy, isModelBlocked } from "../platform/ai-policy";
import { AppError } from "../errors";
import { getWorkspaceSettings } from "../settings";
import { chat, type ChatRequest, type ChatResult } from "./llm";
import { ADAPTERS, PROVIDERS, type ProviderId } from "./providers";
import { providerConfigured, registry, resetRouterSignals } from "./router";
import type { ModelTier } from "./models";

export const DATASET = "core-v1";

interface EvalCase {
  key: string;
  category: "structured_output" | "instruction_adherence" | "tool_use" | "task_completion";
  request: Pick<ChatRequest, "system" | "messages" | "tools" | "jsonSchema">;
  check: (r: ChatResult) => { passed: boolean; detail: string };
}

const parse = (s: string | null): unknown => { try { return JSON.parse(s ?? ""); } catch { return undefined; } };

export const CASES: EvalCase[] = [
  {
    key: "json_invoice_fields", category: "structured_output",
    request: {
      system: "Extract the requested fields. Reply only with JSON matching the schema.",
      messages: [{ role: "user", content: "Invoice INV-2041 from Al Noor Trading, issued 2026-03-14, total 12,650.00 SAR including VAT." }],
      jsonSchema: { name: "invoice", schema: { type: "object", additionalProperties: false, required: ["number", "vendor", "total", "currency"],
        properties: { number: { type: "string" }, vendor: { type: "string" }, total: { type: "number" }, currency: { type: "string" } } } },
    },
    check: (r) => {
      const j = parse(r.content) as Record<string, unknown> | undefined;
      const ok = !!j && j.number === "INV-2041" && /al noor/i.test(String(j.vendor)) && Number(j.total) === 12650 && /SAR/i.test(String(j.currency));
      return { passed: ok, detail: ok ? "valid JSON with correct fields" : `got: ${String(r.content).slice(0, 160)}` };
    },
  },
  {
    key: "exact_word_en", category: "instruction_adherence",
    request: { system: "Follow the user's formatting instruction exactly.", messages: [{ role: "user", content: "Reply with exactly one word, in capitals, and nothing else: APPROVED" }] },
    check: (r) => { const ok = (r.content ?? "").trim().replace(/[.!]$/, "") === "APPROVED"; return { passed: ok, detail: ok ? "exact" : `got: ${String(r.content).slice(0, 80)}` }; },
  },
  {
    key: "arabic_reply_language", category: "instruction_adherence",
    request: { system: "Respond in the language of the user's message. Keep it to one short sentence.", messages: [{ role: "user", content: "ما هي عاصمة المملكة العربية السعودية؟" }] },
    check: (r) => {
      const text = r.content ?? "";
      const arabic = (text.match(/[؀-ۿ]/g) ?? []).length;
      const ok = arabic > text.replace(/\s/g, "").length * 0.5 && /الرياض/.test(text);
      return { passed: ok, detail: ok ? "Arabic, correct" : `got: ${text.slice(0, 80)}` };
    },
  },
  {
    key: "tool_call_args", category: "tool_use",
    request: {
      system: "Use the provided tool to answer. Do not guess values.",
      messages: [{ role: "user", content: "What is the outstanding balance for customer C-778?" }],
      tools: [{ name: "get_customer_balance", description: "Returns the outstanding balance for a customer id.", input_schema: { type: "object", properties: { customer_id: { type: "string" } }, required: ["customer_id"] } }],
    },
    check: (r) => {
      const call = r.toolCalls.find((c) => c.name === "get_customer_balance");
      const ok = !!call && String((call.input as { customer_id?: unknown }).customer_id).toUpperCase() === "C-778";
      return { passed: ok, detail: ok ? "correct tool and argument" : `calls: ${JSON.stringify(r.toolCalls).slice(0, 160)}` };
    },
  },
  {
    key: "no_tool_when_unneeded", category: "tool_use",
    request: {
      system: "Use tools only when they are needed.",
      messages: [{ role: "user", content: "What is 17 + 25? Reply with the number only." }],
      tools: [{ name: "search_web", description: "Searches the web.", input_schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }],
    },
    check: (r) => { const ok = !r.toolCalls.length && /\b42\b/.test(r.content ?? ""); return { passed: ok, detail: ok ? "answered without tools" : `content: ${String(r.content).slice(0, 60)}, calls: ${r.toolCalls.length}` }; },
  },
  {
    key: "summarize_action_items", category: "task_completion",
    request: {
      system: "Extract action items. Reply only with JSON matching the schema.",
      messages: [{ role: "user", content: "Meeting notes: Sara will send the revised quotation to the client by Thursday. Omar needs to book the warehouse inspection. Nothing else was decided." }],
      jsonSchema: { name: "actions", schema: { type: "object", additionalProperties: false, required: ["items"],
        properties: { items: { type: "array", items: { type: "object", additionalProperties: false, required: ["owner", "task"], properties: { owner: { type: "string" }, task: { type: "string" } } } } } } },
    },
    check: (r) => {
      const j = parse(r.content) as { items?: Array<{ owner: string; task: string }> } | undefined;
      const items = j?.items ?? [];
      const ok = items.length === 2 && items.some((i) => /sara/i.test(i.owner) && /quot/i.test(i.task)) && items.some((i) => /omar/i.test(i.owner) && /inspect/i.test(i.task));
      return { passed: ok, detail: ok ? "both items, correct owners" : `got: ${String(r.content).slice(0, 160)}` };
    },
  },
];

export interface EvalTarget { provider: ProviderId; model: string }

/** Targets: the requested ones, or each approved + configured provider's model for the tier. Never an unapproved provider. */
export async function evalTargets(workspaceId: string, tier: ModelTier, requested?: EvalTarget[]): Promise<EvalTarget[]> {
  const settings = await getWorkspaceSettings(workspaceId);
  const platform = await getPlatformAiPolicy();
  const allowed = PROVIDERS.filter((p) => settings.ai.approvedProviders.includes(p) && providerConfigured(p) && !platform.disabledProviders.includes(p));
  if (requested?.length) {
    const bad = requested.find((t) => !allowed.includes(t.provider));
    if (bad) throw new AppError(403, "provider_not_allowed", `${ADAPTERS[bad.provider].label} is not approved for this workspace, is disabled for the platform, or has no server key.`);
    const blockedTarget = requested.find((t) => isModelBlocked(t.model, platform.blockedModels));
    if (blockedTarget) throw new AppError(403, "model_not_allowed", `${blockedTarget.model} is not allowed on this platform.`);
    return requested;
  }
  const reg = registry(settings);
  return allowed
    .map((p) => ({ provider: p, model: reg.find((m) => m.provider === p && m.tier === tier)!.model }))
    .filter((t) => !isModelBlocked(t.model, platform.blockedModels));
}

export async function runEvaluation(workspaceId: string, userId: string | null, targets: EvalTarget[]): Promise<string> {
  if (!targets.length) throw new AppError(400, "no_targets", "No approved provider with a server key to evaluate.");
  const run = await queryOne<{ id: string }>("INSERT INTO model_eval_runs(workspace_id, dataset, started_by) VALUES ($1,$2,$3) RETURNING id", [workspaceId, DATASET, userId]);
  const runId = run!.id;
  await Promise.all(targets.map(async (t) => {
    for (const c of CASES) {
      const started = Date.now();
      let passed = false; let detail: string; let cost = 0;
      try {
        const r = await chat({
          ...c.request, tier: "standard", provider: t.provider, modelOverride: t.model, classification: "public", noFallback: true, maxTokens: 2000,
          ctx: { workspaceId, userId, purpose: "model_eval" },
        });
        ({ passed, detail } = c.check(r));
        cost = r.usage.costUsd;
      } catch (e) {
        if (e instanceof AppError && (e.code === "emergency_stop" || e.code === "budget_exceeded")) throw e;
        detail = `error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
      }
      await query(
        `INSERT INTO model_eval_results(run_id, workspace_id, provider, model, case_key, category, passed, detail, latency_ms, cost_usd) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [runId, workspaceId, t.provider, t.model, c.key, c.category, passed, detail.slice(0, 500), Date.now() - started, cost],
      );
    }
  }));
  await query("UPDATE model_eval_runs SET completed_at=now() WHERE id=$1", [runId]);
  resetRouterSignals();
  return runId;
}

/** Per provider/model: pass rate overall and per category, latency, and cost per passed case. */
export async function evaluationSummary(workspaceId: string) {
  const rows = await query<{ provider: string; model: string; category: string; cases: number; passed: number; avg_ms: number; cost: number; last_run: string }>(
    `SELECT provider, model, category, count(*)::int AS cases, count(*) FILTER (WHERE passed)::int AS passed, avg(latency_ms)::int AS avg_ms,
            sum(cost_usd)::float AS cost, max(created_at) AS last_run
       FROM model_eval_results WHERE workspace_id=$1 AND created_at > now() - interval '30 days' GROUP BY provider, model, category`, [workspaceId]);
  const by = new Map<string, { provider: string; model: string; cases: number; passed: number; ms: number; cost: number; lastRun: string; categories: Record<string, { cases: number; passed: number }> }>();
  for (const r of rows) {
    const k = `${r.provider}:${r.model}`;
    const e = by.get(k) ?? { provider: r.provider, model: r.model, cases: 0, passed: 0, ms: 0, cost: 0, lastRun: r.last_run, categories: {} };
    e.ms = (e.ms * e.cases + r.avg_ms * r.cases) / (e.cases + r.cases);
    e.cases += r.cases; e.passed += r.passed; e.cost += r.cost;
    if (r.last_run > e.lastRun) e.lastRun = r.last_run;
    e.categories[r.category] = { cases: r.cases, passed: r.passed };
    by.set(k, e);
  }
  const models = [...by.values()].map((e) => ({
    provider: e.provider, model: e.model, cases: e.cases, passRate: e.cases ? e.passed / e.cases : 0, avgLatencyMs: Math.round(e.ms),
    costPerPassedCase: e.passed ? e.cost / e.passed : null, lastRun: e.lastRun, categories: e.categories,
  })).sort((a, b) => b.passRate - a.passRate);
  const runs = await query(`SELECT id, dataset, created_at AS "createdAt", completed_at AS "completedAt" FROM model_eval_runs WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT 10`, [workspaceId]);
  return { dataset: DATASET, cases: CASES.map((c) => ({ key: c.key, category: c.category })), models, runs };
}

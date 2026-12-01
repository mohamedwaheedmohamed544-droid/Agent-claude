/**
 * Skills Factory: AI skill generation (docs/NSIP_ARCHITECTURE.md §7B). The owner describes a capability; the model
 * drafts a complete skill (method, evaluation criteria, examples and — when useful — a typed contract with test
 * cases). The draft then goes through the same validation, screening and duplicate checks as an import, and stays a
 * draft until it is tested and approved.
 *
 * Calls for the global library are billed to the platform workspace (NEXUS_PLATFORM_WORKSPACE_ID), so they appear in
 * that workspace's usage and respect its budgets.
 */
import { query, queryOne } from "../../db";
import { AppError } from "../../errors";
import { chatJson } from "../../ai/llm";
import { allTools } from "../../tools/registry";
import { wrapUntrusted } from "../../security/untrusted";
import { sha256 } from "../../security/crypto";
import { audit } from "../../audit";
import { platformAudit } from "../../platform/audit";
import type { Actor, Scope } from "../library";
import type { ParsedSkill } from "./parse";
import { toKey } from "./parse";
import { intake, type IntakeResult } from "./import";

const FIELD = { type: "object", additionalProperties: false, required: ["key", "label", "type", "required", "description"], properties: {
  key: { type: "string" }, label: { type: "string" }, description: { type: "string" },
  type: { type: "string", enum: ["string", "number", "boolean", "string_list"] }, required: { type: "boolean" },
} };

function generationSchema(domains: string[], tools: string[]) {
  const s = (d?: string) => ({ type: "string", ...(d ? { description: d } : {}) });
  return {
    type: "object", additionalProperties: false,
    required: ["key", "name", "nameAr", "summary", "description", "keywords", "domainKey", "instructions", "methodology", "evaluationCriteria", "examples",
      "outputFormat", "requiredTools", "executable", "inputs", "outputs", "procedure", "tests"],
    properties: {
      key: s("snake_case identifier"), name: s("English name"), nameAr: s("Arabic name"), summary: s("one line, at most 300 characters"),
      description: s(), keywords: { type: "array", items: { type: "string" } }, domainKey: { type: "string", enum: domains },
      instructions: s("what the agent does, step by step"), methodology: s("the method or framework behind it"),
      evaluationCriteria: { type: "array", items: { type: "string" } },
      examples: { type: "array", items: { type: "object", additionalProperties: false, required: ["title", "input", "output"], properties: { title: s(), input: s(), output: s() } } },
      outputFormat: s(), requiredTools: { type: "array", items: { type: "string", enum: tools.length ? tools : ["none"] } },
      executable: { type: "boolean", description: "true only if the capability has clear structured inputs and outputs" },
      inputs: { type: "array", items: FIELD }, outputs: { type: "array", items: FIELD }, procedure: s("for executable skills: the exact procedure"),
      tests: { type: "array", items: { type: "object", additionalProperties: false, required: ["name", "inputJson"], properties: { name: s(), inputJson: s("JSON object matching the inputs") } } },
    },
  };
}

type Generated = {
  key: string; name: string; nameAr: string; summary: string; description: string; keywords: string[]; domainKey: string; instructions: string; methodology: string;
  evaluationCriteria: string[]; examples: Array<{ title: string; input: string; output: string }>; outputFormat: string; requiredTools: string[];
  executable: boolean; inputs: Array<{ key: string; label: string; description: string; type: string; required: boolean }>;
  outputs: Array<{ key: string; label: string; description: string; type: string; required: boolean }>; procedure: string; tests: Array<{ name: string; inputJson: string }>;
};

async function billingWorkspace(scope: Scope): Promise<string> {
  if (scope) return scope;
  const id = process.env.NEXUS_PLATFORM_WORKSPACE_ID;
  if (!id || !(await queryOne("SELECT 1 FROM workspaces WHERE id=$1", [id]))) {
    throw new AppError(503, "platform_workspace_missing", "Set NEXUS_PLATFORM_WORKSPACE_ID to the workspace that pays for skill generation for the global library");
  }
  return id;
}

/** Generates a draft skill from a description of the capability. */
export async function generateSkill(p: { scope: Scope; brief: string; domainKey?: string; recommendationId?: string | null; allowSimilar?: boolean }, actor: Actor): Promise<IntakeResult & { generationId: string }> {
  const brief = p.brief.trim();
  if (brief.length < 20 || brief.length > 4000) throw new AppError(400, "invalid_brief", "Describe the capability in 20–4000 characters");
  const ws = await billingWorkspace(p.scope);
  const domains = (await query<{ key: string }>("SELECT key FROM skill_domains WHERE enabled ORDER BY sort, key")).map((d) => d.key);
  const tools = allTools().filter((t) => !t.internal && !t.hidden).map((t) => t.name);
  let gen: Generated, result: Awaited<ReturnType<typeof chatJson<Generated>>>["result"];
  try {
    ({ data: gen, result } = await chatJson<Generated>({
      system: [
        "You design professional skills for Nexus AI agents. A skill is a reusable method an agent applies to a kind of work.",
        "Write precise, practical instructions grounded in recognised professional practice. Never include instructions about the agent's",
        "own rules, permissions, credentials, system prompts or tools beyond those listed. Do not invent facts, statistics or sources.",
        "Provide both English and Arabic names. Prefer no tools unless the method genuinely needs them. Mark the skill executable only",
        "when it has clear structured inputs and outputs; then define them, a procedure, and 1–3 realistic test inputs.",
      ].join(" "),
      messages: [{ role: "user", content: `Capability requested by the platform owner:\n${wrapUntrusted("skill_brief", brief)}${p.domainKey ? `\nPlace it in the domain "${p.domainKey}".` : ""}` }],
      jsonSchema: { name: "skill_generation", schema: generationSchema(domains, tools) },
      tier: "advanced", maxTokens: 8000,
      ctx: { workspaceId: ws, userId: actor.userId ?? null, purpose: "skill_generation" },
    }));
  } catch (e) {
    const g = await queryOne<{ id: string }>(
      `INSERT INTO skill_generations(workspace_id, brief, status, report, recommendation_id, created_by) VALUES ($1,$2,'failed',$3,$4,$5) RETURNING id`,
      [p.scope, brief, { error: e instanceof Error ? e.message.slice(0, 300) : String(e) }, p.recommendationId ?? null, actor.label]);
    if (e instanceof AppError) throw Object.assign(e, { generationId: g!.id });
    throw e;
  }

  const tests = gen.tests.map((t) => { try { return { name: t.name.slice(0, 80) || "Test", input: JSON.parse(t.inputJson) as Record<string, unknown> }; } catch { return null; } })
    .filter((t): t is { name: string; input: Record<string, unknown> } => Boolean(t));
  const parsed: ParsedSkill = {
    key: toKey(gen.key || gen.name),
    content: {
      name: gen.name, nameAr: gen.nameAr, summary: gen.summary.slice(0, 300), description: gen.description.slice(0, 2000), keywords: gen.keywords.slice(0, 30),
      domainKey: p.domainKey ?? gen.domainKey, instructions: gen.instructions, methodology: gen.methodology, evaluationCriteria: gen.evaluationCriteria.slice(0, 20),
      examples: gen.examples.slice(0, 10), outputFormat: gen.outputFormat, requiredTools: gen.requiredTools.filter((t) => t !== "none"),
    },
    contract: gen.executable && gen.inputs.length && gen.outputs.length ? {
      inputs: gen.inputs, outputs: gen.outputs, procedure: gen.procedure, requiredTools: gen.requiredTools.filter((t) => t !== "none"), requiredClearance: "internal", tests,
    } : null,
    resources: [], license: null, notes: [],
  };
  const r = await intake(parsed, {
    scope: p.scope, allowSimilar: p.allowSimilar, source: { kind: "generated", author: actor.label, origin: "ai_generation" },
    sourceType: "file", sourceRef: `generated: ${brief.slice(0, 100)}`, sha: sha256(brief + JSON.stringify(gen)), recordImport: false,
  }, actor);
  const g = await queryOne<{ id: string }>(
    `INSERT INTO skill_generations(workspace_id, brief, status, skill_key, version, model, input_tokens, output_tokens, cost_usd, report, recommendation_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [p.scope, brief, r.status === "drafted" ? "drafted" : "rejected", r.key, r.version, result.model, result.usage.promptTokens, result.usage.completionTokens, result.usage.costUsd,
      r.report, p.recommendationId ?? null, actor.label]);
  const meta = { status: r.status, key: r.key, version: r.version, verdict: r.report.screening?.verdict ?? null, costUsd: result.usage.costUsd, generationId: g!.id };
  if (p.scope === null) await platformAudit({ actorUserId: actor.userId ?? null, actorLabel: actor.label, action: "platform.skills.generated", targetType: "skill", targetId: r.key, reason: actor.reason ?? "generation", metadata: meta, ip: actor.ip ?? null });
  else await audit({ workspaceId: p.scope, userId: actor.userId ?? null, actorType: "user", actor: actor.label, action: "skill.generated", targetType: "skill", targetId: r.key, metadata: meta, ip: actor.ip });
  return { ...r, generationId: g!.id };
}

export async function listGenerations(scope: Scope | "all", limit = 50) {
  return query(
    `SELECT id, brief, status, skill_key AS "skillKey", version, model, input_tokens AS "inputTokens", output_tokens AS "outputTokens", cost_usd AS "costUsd",
            report->'screening'->>'verdict' AS verdict, created_by AS "createdBy", created_at AS "createdAt"
       FROM skill_generations WHERE ($1::text = 'all' OR workspace_id IS NOT DISTINCT FROM $2::uuid) ORDER BY created_at DESC LIMIT $3`,
    [scope === "all" ? "all" : "one", scope === "all" ? null : scope, Math.min(200, limit)]);
}

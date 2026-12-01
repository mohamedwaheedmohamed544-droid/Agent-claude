/**
 * Customer boundary for agent data (owner decision: skills are a backend-only capability).
 *
 * Customers — every workspace role, owners and admins included — never see, choose or change an agent's skills. Agents
 * keep using their skills automatically; skills are managed only in the owner-only admin panel. Every customer API that
 * returns or accepts agent configurations (agents, templates, drafts, validation, onboarding blueprints) goes through
 * these helpers:
 *   - outbound: `skills` assignments, skill records, skill names, `missingSkills`/`missingTools` and skill-related
 *     validation messages are removed, and the skill sections of system-prompt previews are cut out;
 *   - inbound: any `skills` field a customer sends is ignored and replaced with the assignments the server decides
 *     (the agent's existing ones on update, the template's or the AI draft's on create).
 * The registry itself (createAgent/updateAgent/saveSkill …) is unchanged, so tests and the admin panel can still set skills.
 *
 * Server module (crypto, registry lookups): client code may only `import type` from it.
 */
import { z } from "zod";
import { AppError } from "../errors";
import { decryptSecret, encryptSecret, hasEncryptionKey } from "../security/crypto";
import type { AgentDefinitionInput, AgentDraftProposal, AgentRecord, AgentSkillAssignment, AgentValidation, TemplateRecord } from "./types";

export type CustomerAgentConfig = Omit<AgentDefinitionInput, "skills">;
export type CustomerAgentRecord = Omit<AgentRecord, "skills">;
export type CustomerValidation = Omit<AgentValidation, "missingSkills" | "missingTools">;
export type CustomerTemplate = Omit<TemplateRecord, "config"> & { config: CustomerAgentConfig };
export interface CustomerDraftProposal {
  config: CustomerAgentConfig;
  rationale: string;
  validation: CustomerValidation;
  /** Opaque, sealed reference to the server-chosen capabilities of this draft; pass it back when creating the agent. */
  draftToken: string | null;
}

/** Drops the `skills` key from any object (agent record, config, list item). */
export function withoutSkills<T extends object>(o: T): Omit<T, "skills"> {
  const { skills: _s, ...rest } = o as T & { skills?: unknown };
  void _s;
  return rest;
}

export function customerAgent<T extends AgentRecord>(a: T): Omit<T, "skills"> {
  return withoutSkills(a);
}

export function customerTemplate(t: TemplateRecord): CustomerTemplate {
  return { ...t, config: withoutSkills(t.config) };
}

const SKILL_TEXT = /skill/i;
const NEEDS_TOOLS = /needs tool\(s\) the agent may not use: (.+)$/;

/**
 * Validation as shown to customers: skill warnings are dropped; an error caused by a skill (which the customer cannot
 * see or change) is reworded without naming it — a missing tool points at the Tools section, anything else is generic.
 */
export function customerValidation(v: AgentValidation): CustomerValidation {
  const isSkill = (e: { field: string; message: string }) => e.field === "skills" || e.field.startsWith("skills.") || SKILL_TEXT.test(e.message);
  const errors = v.errors.map((e) => {
    if (!isSkill(e)) return e;
    const tools = NEEDS_TOOLS.exec(e.message)?.[1];
    return tools
      ? { field: "tools", message: `This agent's built-in capabilities need these tools: ${tools}` }
      : { field: "config", message: "This agent's built-in capabilities need attention from the platform team" };
  });
  const dedup = errors.filter((e, i) => errors.findIndex((x) => x.field === e.field && x.message === e.message) === i);
  return { errors: dedup, warnings: v.warnings.filter((w) => !isSkill(w)) };
}

/** Re-throws an `invalid_agent` registry error with customer-safe messages and details; other errors pass through. */
export function customerError(e: unknown): never {
  if (e instanceof AppError && e.code === "invalid_agent" && e.details && typeof e.details === "object" && "errors" in (e.details as object)) {
    const v = customerValidation(e.details as AgentValidation);
    throw new AppError(e.status, e.code, v.errors.map((x) => `${x.field}: ${x.message}`).join("; ") || "Invalid agent configuration", v);
  }
  if (e instanceof AppError && SKILL_TEXT.test(e.message)) throw new AppError(e.status, e.code, "This agent's built-in capabilities need attention from the platform team");
  throw e;
}

/** Runs a registry command and translates its validation error for customers. */
export async function asCustomer<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { return customerError(e); }
}

/** Sections of a compiled system prompt that end the skills block (see compileAgent in runtime.ts). */
const AFTER_SKILLS = ["\n\nYou report to ", "\n\nYou collaborate with: ", "\n\nPermission ceiling: "];
const SKILL_SECTIONS = ["\n\nSkills you apply:\n", "\n\nExecutable skills — "];

/** Removes the "Skills you apply" and "Executable skills" sections from a system-prompt preview. */
export function customerSystemPrompt(prompt: string): string {
  const starts = SKILL_SECTIONS.map((m) => prompt.indexOf(m)).filter((i) => i >= 0);
  if (!starts.length) return prompt;
  const start = Math.min(...starts);
  const ends = AFTER_SKILLS.map((m) => prompt.indexOf(m, start + 2)).filter((i) => i >= 0);
  const end = ends.length ? Math.min(...ends) : prompt.length;
  return prompt.slice(0, start) + prompt.slice(end);
}

/** A customer-submitted configuration with its `skills` replaced by the server-decided assignments. */
export function withServerSkills(raw: unknown, skills: AgentSkillAssignment[]): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  return { ...withoutSkills(raw as Record<string, unknown>), skills: skills.map((s) => ({ key: s.key, mandatory: s.mandatory })) };
}

/** A customer patch with any `skills` removed, so updateAgent's merge keeps the agent's existing assignments. */
export function customerPatch(patch: Record<string, unknown>): Partial<AgentDefinitionInput> {
  return withoutSkills(patch) as Partial<AgentDefinitionInput>;
}

// ── AI drafts: the capabilities the server chose travel back to the create call sealed (encrypted), never readable ──

const DRAFT_TTL_MS = 24 * 3600_000;
const Sealed = z.object({ w: z.string(), e: z.number(), s: z.array(z.object({ key: z.string().max(80), mandatory: z.boolean() })).max(40) });

export function sealDraftSkills(workspaceId: string, skills: AgentSkillAssignment[]): string | null {
  if (!skills.length || !hasEncryptionKey()) return null;
  return encryptSecret(JSON.stringify({ w: workspaceId, e: Date.now() + DRAFT_TTL_MS, s: skills.map((s) => ({ key: s.key, mandatory: s.mandatory })) }));
}

/** The draft's skill assignments, or [] for a missing, foreign, expired or tampered token. */
export function openDraftSkills(token: string | null | undefined, workspaceId: string): AgentSkillAssignment[] {
  if (!token || !hasEncryptionKey()) return [];
  try {
    const v = Sealed.parse(JSON.parse(decryptSecret(token)));
    return v.w === workspaceId && v.e > Date.now() ? v.s : [];
  } catch {
    return [];
  }
}

/**
 * Skill assignments for a customer-created agent, decided by the server: the agent's own (when it exists), else the
 * template's, else the sealed AI draft's, else none.
 */
export async function serverSkillsFor(workspaceId: string, b: { slug?: string | null; templateKey?: string | null; draftToken?: string | null }): Promise<AgentSkillAssignment[]> {
  const { getAgentRecord, listTemplates } = await import("./registry");
  if (b.slug) {
    const a = await getAgentRecord(workspaceId, b.slug);
    if (a) return a.skills;
  }
  if (b.templateKey) {
    const tpl = (await listTemplates(workspaceId)).find((t) => t.key === b.templateKey);
    if (tpl) return tpl.config.skills ?? [];
  }
  return openDraftSkills(b.draftToken, workspaceId);
}

export function customerDraft(workspaceId: string, p: AgentDraftProposal): CustomerDraftProposal {
  return { config: withoutSkills(p.config), rationale: p.rationale, validation: customerValidation(p.validation), draftToken: sealDraftSkills(workspaceId, p.config.skills) };
}

// ── Onboarding blueprints ──

/** Removes per-agent skill lists and skill-related generation warnings from a blueprint record (shape-tolerant). */
export function customerBlueprint<T>(record: T): T {
  if (!record || typeof record !== "object") return record;
  const r = record as Record<string, unknown> & { blueprint?: { agents?: unknown[] }; report?: { validation?: Array<{ slug: string; warnings: string[] }> } | null };
  const out: Record<string, unknown> = { ...r };
  if (r.blueprint && Array.isArray(r.blueprint.agents)) {
    out.blueprint = { ...r.blueprint, agents: r.blueprint.agents.map((a) => (a && typeof a === "object" ? withoutSkills(a as object) : a)) };
  }
  if (r.report && Array.isArray(r.report.validation)) {
    out.report = { ...r.report, validation: r.report.validation.map((v) => ({ ...v, warnings: v.warnings.filter((w) => !SKILL_TEXT.test(w)) })) };
  }
  return out as T;
}

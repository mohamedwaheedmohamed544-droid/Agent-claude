import { z } from "zod";
import { queryOne, type Queryable } from "./db";

/** Credit limits (Nexus credits). Customers see and set usage in credits only, never tokens or provider prices. */
const MAX_CREDITS = 1_000_000_000_000;
const creditLimit = z.number().int().min(0).max(MAX_CREDITS);
const limitPair = z.object({ dailyCredits: creditLimit.optional(), monthlyCredits: creditLimit.optional() });
const validTimeZone = (tz: string) => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } };

const tierModels = z.object({ fast: z.string().max(100).optional(), standard: z.string().max(100).optional(), advanced: z.string().max(100).optional() }).optional();

export const WorkspaceSettingsSchema = z.object({
  /** Halts all agent execution and tool calls in the workspace. */
  emergencyStop: z.boolean().default(false),
  /** Level 3 (modify) actions run without approval when true. Level 4 ALWAYS requires approval. */
  autoApproveLevel3: z.boolean().default(false),
  /** Tools disabled for this workspace. */
  disabledTools: z.array(z.string()).default([]),
  /** Max steps executed concurrently within one task. */
  maxParallelSteps: z.number().int().min(1).max(6).default(3),
  /** Optional per-workspace model overrides (must be models the API account can access). */
  models: z
    .object({
      primary: z.string().max(100).optional(),
      fallback: z.string().max(100).optional(),
      fast: z.string().max(100).optional(),
      advanced: z.string().max(100).optional(),
    })
    .default({}),
  /** Workspace daily credit limit, per calendar day in budgets.timezone. 0 = unlimited. */
  dailyCreditLimit: creditLimit.default(0),
  /**
   * Resource hierarchy (Product Master V1.1 §9): workspace monthly credit limit, department and agent credit budgets
   * (daily and/or monthly), and the share of a budget at which admins are alerted before the hard stop.
   * (Budgets were in estimated USD, then tokens, before; those values are no longer read.)
   */
  budgets: z.object({
    monthlyCreditLimit: creditLimit.default(0),
    alertAtPct: z.number().int().min(50).max(99).default(80),
    /** Calendar days and months are counted in this time zone. */
    timezone: z.string().max(64).refine(validTimeZone, "unknown time zone").default("Asia/Riyadh"),
    /** Keyed by department key. */
    departments: z.record(z.string().max(80), limitPair).default({}),
    /** Keyed by agent slug. */
    agents: z.record(z.string().max(80), limitPair).default({}),
  }).default({ monthlyCreditLimit: 0, alertAtPct: 80, timezone: "Asia/Riyadh", departments: {}, agents: {} }),
  /**
   * Retention (Product Master V1.1 §10): days after which data is purged by the cron tick. 0 = keep forever.
   * Minimums protect history: 30 days for conversations and finished tasks, 365 days for the audit log.
   */
  retention: z.object({
    conversationsDays: z.number().int().refine((n) => n === 0 || (n >= 30 && n <= 3650), "0 or 30–3650 days").default(0),
    tasksDays: z.number().int().refine((n) => n === 0 || (n >= 30 && n <= 3650), "0 or 30–3650 days").default(0),
    auditDays: z.number().int().refine((n) => n === 0 || (n >= 365 && n <= 3650), "0 or 365–3650 days").default(0),
  }).default({ conversationsDays: 0, tasksDays: 0, auditDays: 0 }),
  /**
   * Self-optimizing runtime: "auto" learns from outcomes and acts (cheaper tier when proven, escalation on failure,
   * reuse of identical decisions, context compaction); "observe" records outcomes only; "off" disables it.
   */
  optimizer: z.object({ mode: z.enum(["auto", "observe", "off"]).default("auto") }).default({ mode: "auto" }),
  /** Agent-proposed memories need user approval unless this is true. */
  autoApproveAgentMemories: z.boolean().default(false),
  /**
   * AI provider policy (Blueprint §8.4). Only approved providers are ever called; each provider has a ceiling on
   * the data classification it may receive; fallbacks never leave the approved list.
   */
  ai: z.object({
    approvedProviders: z.array(z.enum(["anthropic", "openai", "google"])).min(1).default(["anthropic"]),
    classificationCeiling: z.object({
      anthropic: z.enum(["public", "internal", "confidential", "restricted"]).default("confidential"),
      openai: z.enum(["public", "internal", "confidential", "restricted"]).default("internal"),
      google: z.enum(["public", "internal", "confidential", "restricted"]).default("internal"),
    }).default({ anthropic: "confidential", openai: "internal", google: "internal" }),
    /**
     * quality = best evaluated model first; cost = cheapest first; balanced = evaluation score, then cost;
     * split = genuinely spread live traffic across approved providers by trafficSplit's weights (see below).
     */
    routing: z.enum(["quality", "balanced", "cost", "split"]).default("balanced"),
    /** same_provider = only the chosen provider's other models; approved_providers = any approved provider. */
    fallback: z.enum(["same_provider", "approved_providers"]).default("same_provider"),
    preferredProvider: z.enum(["anthropic", "openai", "google"]).nullable().default(null),
    /**
     * Weight (any positive number; normalized at call time, need not sum to 100) each provider gets when
     * routing="split". A provider missing from this map, or with weight 0, never wins the split — it may still be
     * used as a same/approved-provider fallback. Ignored when preferredProvider is set (that always wins), or when
     * the weights of every approved, capable provider are 0 (falls back to "balanced" ordering).
     */
    trafficSplit: z.object({ anthropic: z.number().min(0).max(1000), openai: z.number().min(0).max(1000), google: z.number().min(0).max(1000) }).partial().default({}),
    /** Per-provider model per tier (overrides the platform defaults). */
    models: z.object({ anthropic: tierModels, openai: tierModels, google: tierModels }).partial().default({}),
  }).default({ approvedProviders: ["anthropic"], classificationCeiling: { anthropic: "confidential", openai: "internal", google: "internal" }, routing: "balanced", fallback: "same_provider", preferredProvider: null, trafficSplit: {}, models: {} }),
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettingsSchema>;

/**
 * Stored settings → typed settings. If one field is invalid (e.g. a value saved before a validation rule changed), only
 * that field falls back to its default; the others — emergency stop, budgets, credit limit, disabled tools — are kept.
 * Falling back wholesale would silently switch safety controls off.
 */
export function parseSettings(raw: unknown): WorkspaceSettings {
  const r = WorkspaceSettingsSchema.safeParse(raw ?? {});
  if (r.success) return r.data;
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, field] of Object.entries(WorkspaceSettingsSchema.shape)) {
    if (!(key in src)) continue;
    if ((field as z.ZodType).safeParse(src[key]).success) kept[key] = src[key];
    else dropped.push(key);
  }
  if (dropped.length) console.warn(JSON.stringify({ level: "warn", msg: "settings.invalid_fields_reset", fields: dropped }));
  return WorkspaceSettingsSchema.parse(kept);
}

/**
 * `forUpdate`: appends `FOR UPDATE`, locking the workspace row for the rest of the caller's transaction (pass a
 * transaction client as `client`). A caller that reads settings here, then later writes the whole `settings` column
 * back (a read-modify-write), must set this — otherwise a concurrent writer doing the same can silently discard its
 * change or have its own discarded. See updateWorkspaceAiPolicy (platform/ai-policy.ts) and /api/settings's PATCH,
 * which both lock the same row this way so neither can clobber the other.
 */
export async function getWorkspaceSettings(workspaceId: string, client?: Queryable, forUpdate = false): Promise<WorkspaceSettings> {
  const row = await queryOne<{ settings: unknown }>(`SELECT settings FROM workspaces WHERE id=$1${forUpdate ? " FOR UPDATE" : ""}`, [workspaceId], client);
  return parseSettings(row?.settings);
}

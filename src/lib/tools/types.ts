import type { z } from "zod";

/**
 * Risk levels (autonomy policy):
 * 1 Read      – automatic
 * 2 Prepare   – automatic (drafts, internal deliverables; no external effect)
 * 3 Modify    – approval unless workspace enables autoApproveLevel3
 * 4 External  – ALWAYS explicit approval, bound to exact parameters
 */
export type RiskLevel = 1 | 2 | 3 | 4;

export interface ToolContext {
  workspaceId: string;
  userId: string | null;
  taskId: string | null;
  stepId: string | null;
  agentSlug: string | null;
  conversationId: string | null;
  /** Stable key for external side effects (forwarded as Idempotency-Key where supported). */
  idempotencyKey?: string;
  /** Whether the calling agent may read other agents' private memory. */
  memoryAccess?: "own" | "shared";
  /** Highest data classification the calling agent may receive. */
  dataClearance?: "internal" | "confidential" | "restricted";
  /** Highest classification of workspace data this step has actually read so far (the step's live Checkpoint.classification, not the agent's static dataClearance ceiling). A tool that forwards content to an AI provider directly (e.g. web_search) gates on this, the same value chat() calls are gated on. */
  classification?: string | null;
  /** Integrations the calling agent may use; null/absent = any connected integration. */
  allowedIntegrations?: string[] | null;
  /** The approval that authorised this call (approval-gated tools only). */
  approvalId?: string | null;
}

export interface ApprovalPreview {
  /** One-line human readable description of exactly what will happen. */
  summary: string;
  /** Where the effect lands (email recipient, URL, calendar, record id…). */
  destination?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- heterogeneous tool registry
export interface ToolDefinition<I = any> {
  name: string;
  description: string;
  category: "knowledge" | "memory" | "web" | "documents" | "data" | "operations" | "communication" | "integration";
  riskLevel: RiskLevel;
  input: z.ZodType<I>;
  /** Human-readable description of the output shape (stored in tool_registry.output_schema). */
  output: Record<string, unknown>;
  requiredPermissions: string[];
  /** Integration provider that must be connected (e.g. 'google', 'microsoft'). */
  integration?: string;
  timeoutMs?: number;
  /** Platform-internal (e.g. human review checkpoints): never offered to or callable by agents. */
  internal?: boolean;
  /**
   * Platform plumbing (the skills library): callable by agents, never shown to customers — excluded from tool lists,
   * task traces, analytics, the office feed and the audit view.
   */
  hidden?: boolean;
  /** Needs a person every time (e.g. asking a question). Safe at any risk ceiling because nothing happens without them. */
  alwaysAsk?: boolean;
  /**
   * The effect is safe to repeat with the same idempotency key: the external provider de-duplicates it (calendar
   * event ids, Drive file ids, HubSpot email uniqueness) or the effect is internal and transactional. When true, an
   * attempt interrupted by a crash or timeout is retried automatically with the same key; when false (email, webhooks)
   * the outcome is recorded as unknown and a person must verify before it can run again.
   */
  repeatSafe?: boolean;
  preview?: (input: I) => ApprovalPreview;
  handler: (input: I, ctx: ToolContext) => Promise<unknown>;
}

export function defineTool<I>(t: ToolDefinition<I>): ToolDefinition<I> {
  return t;
}

/** Errors a tool can raise to give the model actionable feedback without failing the step. */
export class ToolUserError extends Error {}

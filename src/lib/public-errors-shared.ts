/**
 * Client-safe part of the user-facing error mapping (no server imports): the English messages per code, detection of
 * technical text, and a display helper for stored messages. See public-errors.ts for the server-side mapping.
 */
/** English messages per code; keep in sync with `errors.*` keys in src/i18n/messages/common.ts. */
export const PUBLIC_MESSAGES: Record<string, string> = {
  budget_exceeded: "The AI budget for this period has been reached. An admin can raise it in Settings → Budgets; the task can then be retried.",
  task_budget_exceeded: "This task reached its per-task credit safety limit. An admin can raise it in Settings → Budgets, or review the task before resuming it.",
  ai_credit_exhausted: "The AI provider account has run out of credit. An admin needs to add credit with the provider; the task can then be retried.",
  ai_auth_error: "The AI provider rejected the platform's API key. An admin needs to check the key in the deployment settings.",
  ai_permission_error: "The AI provider does not allow this request with the current key. An admin needs to check the provider account.",
  ai_provider_error: "The AI service is temporarily unavailable. Please try again in a few minutes.",
  rate_limited: "The AI service is busy right now. The task will try again shortly.",
  no_approved_provider: "No approved AI provider may process this data. An admin can review the AI policy in Settings.",
  provider_not_allowed: "This agent's AI provider is not allowed by the workspace AI policy. An admin can change the agent or the policy.",
  account_suspended: "This account is suspended, so nothing new can run. You can still view and export your data.",
  model_not_allowed: "The AI model for this step is not available on this platform. An admin can choose another model for the agent.",
  no_capable_model: "No approved AI model supports what this task needs. An admin can review the AI models in Settings.",
  model_capability_missing: "The AI model chosen for this agent cannot do what this task needs. An admin can choose another model for the agent.",
  model_refusal: "The AI model declined this request.",
  invalid_model_output: "The AI returned an unusable answer. Please try again.",
  emergency_stop: "Emergency stop is active for this workspace.",
  agent_unavailable: "The agent for this step is no longer available.",
  timeout: "The step took too long and was stopped. Please try again.",
  unknown: "Something went wrong while running this step. Please try again; if it keeps failing, contact an admin.",
};

export const TECHNICAL = /[{}[\]]|request_id|req_[A-Za-z0-9]{6}|stack trace|\bat \S+ \(|Error:|ECONN|ETIMEDOUT|status code|\b(?:status|HTTP|code)\s*[45]\d\d\b|invalid_request_error|https?:\/\//i;

export function codeFromText(text: string): string | null {
  if (/credit balance|purchase credits|insufficient_quota|exceeded your current quota|billing/i.test(text)) return "ai_credit_exhausted";
  if (/rate.?limit|too many requests|overloaded|\b429\b|\b529\b/i.test(text)) return "rate_limited";
  if (/api key|authentication|unauthori[sz]ed|\b401\b/i.test(text)) return "ai_auth_error";
  if (/timed out|timeout|ETIMEDOUT/i.test(text)) return "timeout";
  return null;
}

/**
 * For display: a stored error message that predates the mapping (or comes from elsewhere) is replaced by the generic
 * message when it looks technical. Safe to call on already-friendly text.
 */
export function displayableError(message: string | null | undefined, code?: string | null): { code: string; message: string } | null {
  if (!message) return null;
  if (code && PUBLIC_MESSAGES[code]) return { code, message };
  if (!TECHNICAL.test(message)) return { code: code ?? "custom", message };
  const c = codeFromText(message) ?? "unknown";
  return { code: c, message: PUBLIC_MESSAGES[c] };
}

/**
 * User-facing error messages. Errors from AI providers, budgets and internal checks are turned into a short message a
 * business user can act on, plus a stable `code` the UI translates (`errors.<code>` in the i18n dictionaries). The raw
 * technical text (provider JSON, request ids, stack traces) never reaches the UI: it is kept only in audit records,
 * redacted.
 */
import { AppError } from "./errors";
import { redactSecrets } from "./security/crypto";
import { PUBLIC_MESSAGES, TECHNICAL, codeFromText } from "./public-errors-shared";

export { PUBLIC_MESSAGES, displayableError } from "./public-errors-shared";

export interface PublicError {
  code: string;
  /** English fallback; the UI shows `errors.<code>` in the user's language when a translation exists. */
  message: string;
  /** Redacted technical detail for audit records only (never shown to users). */
  technical: string;
}

/**
 * Maps any thrown value to a user-facing error. Known AppError codes keep their (already human) message where the
 * platform wrote one for users, e.g. the budget message names the budget; provider and unknown errors get a generic,
 * actionable message.
 */
export function publicError(e: unknown): PublicError {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  const technical = redactSecrets(raw).slice(0, 1000);
  if (e instanceof AppError) {
    if (e.code === "budget_exceeded" || e.code === "task_budget_exceeded" || e.code === "emergency_stop" || e.code === "agent_unavailable") {
      return { code: e.code, message: TECHNICAL.test(e.message) ? PUBLIC_MESSAGES[e.code] : e.message, technical };
    }
    if (e.code === "ai_account_error") {
      const c = codeFromText(raw) ?? "ai_permission_error";
      return { code: c, message: PUBLIC_MESSAGES[c], technical };
    }
    if (PUBLIC_MESSAGES[e.code]) return { code: e.code, message: PUBLIC_MESSAGES[e.code], technical };
    if (e.status === 429) return { code: "rate_limited", message: PUBLIC_MESSAGES.rate_limited, technical };
    const fromText = codeFromText(raw);
    if (fromText) return { code: fromText, message: PUBLIC_MESSAGES[fromText], technical };
    // Other platform errors are written for users (validation, permissions); keep them unless they look technical.
    if (e.status < 500 && !TECHNICAL.test(e.message)) return { code: e.code, message: e.message.slice(0, 500), technical };
    return { code: "unknown", message: PUBLIC_MESSAGES.unknown, technical };
  }
  const fromText = codeFromText(raw);
  if (fromText) return { code: fromText, message: PUBLIC_MESSAGES[fromText], technical };
  return { code: "unknown", message: PUBLIC_MESSAGES.unknown, technical };
}

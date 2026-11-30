/** User-facing error mapping: raw provider text never reaches the UI; known situations get an actionable message. */
import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import { publicError } from "@/lib/public-errors";
import { displayableError } from "@/lib/public-errors-shared";
import { createT } from "@/i18n";
import { errorText } from "@/components/error-text";

const RAW = 'AI provider error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."},"request_id":"req_011CXYZabcdef"}';

describe("publicError", () => {
  it("turns raw provider JSON into an actionable message and keeps the detail for audit only", () => {
    const p = publicError(new AppError(502, "ai_provider_error", RAW));
    expect(p.code).toBe("ai_provider_error");
    expect(p.message).not.toMatch(/request_id|\{|invalid_request_error/);
    expect(p.technical).toContain("credit balance");
    const credit = publicError(new Error(RAW));
    expect(credit.code).toBe("ai_credit_exhausted");
    expect(credit.message).toMatch(/run out of credit/);
  });

  it("keeps human platform messages (budget) and maps account errors by their text", () => {
    const budget = publicError(new AppError(402, "budget_exceeded", "The daily AI budget of $5 for this workspace has been reached. An admin can raise it in Settings → Budgets."));
    expect(budget).toMatchObject({ code: "budget_exceeded", message: expect.stringContaining("$5") });
    expect(publicError(new AppError(503, "ai_account_error", "invalid x-api-key (401)")).code).toBe("ai_auth_error");
    expect(publicError(new AppError(429, "rate_limited", "slow down")).code).toBe("rate_limited");
    expect(publicError(new AppError(400, "invalid_agent", "name: required")).message).toBe("name: required");
    expect(publicError(new TypeError("Cannot read properties of undefined (reading 'x')")).code).toBe("unknown");
  });
});

describe("display", () => {
  it("hides technical text stored before the mapping existed, and translates by code", () => {
    expect(displayableError(RAW)!.code).toBe("ai_credit_exhausted");
    expect(displayableError("The step could not find the file.")).toEqual({ code: "custom", message: "The step could not find the file." });
    const ar = createT("ar");
    expect(errorText(ar, RAW)).toBe(ar("errors.ai_credit_exhausted"));
    expect(errorText(ar, "anything", "budget_exceeded")).toBe(ar("errors.budget_exceeded"));
    expect(errorText(createT("en"), "Plain words", "custom")).toBe("Plain words");
  });
});

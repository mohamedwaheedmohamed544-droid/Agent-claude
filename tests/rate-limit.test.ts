/** The test-only rate-limit scale can never weaken limits in production. */
import { describe, expect, it } from "vitest";
import { rateLimitScale } from "@/lib/security/rate-limit";

describe("rate limit scale", () => {
  it("applies in development, tests and explicit test deployments", () => {
    expect(rateLimitScale({ NODE_ENV: "test", NEXUS_RATE_LIMIT_SCALE: "50" } as NodeJS.ProcessEnv)).toBe(50);
    expect(rateLimitScale({ NODE_ENV: "production", NEXUS_ALLOW_MOCK: "1", NEXUS_RATE_LIMIT_SCALE: "50" } as NodeJS.ProcessEnv)).toBe(50);
  });
  it("is ignored in production", () => {
    expect(rateLimitScale({ NODE_ENV: "production", NEXUS_RATE_LIMIT_SCALE: "50" } as NodeJS.ProcessEnv)).toBe(1);
    expect(rateLimitScale({ NODE_ENV: "production", VERCEL_ENV: "production", NEXUS_ALLOW_MOCK: "1", NEXUS_RATE_LIMIT_SCALE: "50" } as NodeJS.ProcessEnv)).toBe(1);
  });
  it("never lowers limits", () => {
    expect(rateLimitScale({ NODE_ENV: "test", NEXUS_RATE_LIMIT_SCALE: "0.1" } as NodeJS.ProcessEnv)).toBe(1);
  });
});

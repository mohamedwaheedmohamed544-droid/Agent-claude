/** Secret redaction (last line of defence before text is persisted): real credential shapes are removed, normal prose is kept. */
import { describe, expect, it } from "vitest";
import { containsSecret, redactSecrets } from "@/lib/security/crypto";

const SECRETS: Record<string, string> = {
  openai: "sk-proj-" + "A".repeat(40),
  anthropic: "sk-ant-api03-" + "b".repeat(60),
  google: "AIza" + "C".repeat(35),
  github: "ghp_" + "d".repeat(36),
  aws: "AKIA" + "G".repeat(16),
  stripe: "sk_live_" + "h".repeat(24),
  slack: "xoxb-" + "1".repeat(12) + "-abcdef",
  jwt: "eyJ" + "a".repeat(20) + "." + "b".repeat(20) + "." + "c".repeat(20),
  hubspot: "pat-na1-" + ["1234abcd", "12ab", "34cd", "56ef", "1234567890ab"].join("-"), // synthetic, built at runtime
  dburl: "postgres://user:pass@db.example.com:5432/app",
  mongo: "mongodb+srv://u:p@cluster0.example.net/db",
  bearer: "Authorization: Bearer " + "e".repeat(32),
  keyvalue: 'api_key="' + "f".repeat(24) + '"',
  password: "password=Sup3rSecretValue!",
  privkey: "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
};

describe("redactSecrets", () => {
  for (const [name, secret] of Object.entries(SECRETS)) {
    it(`removes ${name}`, () => {
      const out = redactSecrets(`context before ${secret} context after`);
      expect(out).not.toContain(secret);
      expect(out).toContain("[REDACTED]");
      expect(out).toContain("context before");
      expect(containsSecret(secret)).toBe(true);
    });
  }

  it("keeps normal business text", () => {
    for (const text of [
      "The password policy requires at least 10 characters.",
      "Use a token bucket for rate limiting.",
      "Our API key rotation happens quarterly; contact security.",
      "Revenue grew 12% to SAR 4.2M in Q3.",
      "Call 0501234567 or email ops@example.com",
      // Words that merely contain "sk-" are not keys (they used to be redacted and blocked skill imports).
      "See references/task-router-and-templates.md for the prompts.",
      "Follow the risk-management-framework in the appendix.",
      "Book a desk-sharing-arrangement-for-the-team.",
    ]) {
      expect(redactSecrets(text)).toBe(text);
      expect(containsSecret(text)).toBe(false);
    }
  });
});

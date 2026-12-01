/**
 * Child-process fixture for tests/signup-race.test.ts: runs against an empty, dedicated database (DATABASE_URL) and
 * fires concurrent account creations. Prints a JSON summary. Never run against a real database.
 */
import { createAccount } from "@/lib/auth/accounts";
import { query } from "@/lib/db";

async function main() {
  if (!/test/i.test(new URL(process.env.DATABASE_URL!).pathname)) throw new Error("refusing: not a test database");
  // The old owner-bootstrap variable no longer grants anything: customer accounts never get platform access.
  process.env.NEXUS_PLATFORM_OWNER_EMAIL = "race7@example.test";
  const results = await Promise.allSettled(Array.from({ length: 25 }, (_, i) =>
    createAccount({ email: `race${i}@example.test`, name: `R${i}`, passwordHash: "x", locale: "en", workspaceName: `W${i}` })));
  const dup = await Promise.allSettled(Array.from({ length: 10 }, () =>
    createAccount({ email: "same@example.test", name: "Same", passwordHash: "x", locale: "en", workspaceName: "S" })));
  console.log(JSON.stringify({
    created: results.filter((r) => r.status === "fulfilled").length,
    platformRoles: (await query<{ n: number }>("SELECT count(*)::int AS n FROM platform_roles"))[0].n,
    platformAuditEntries: (await query<{ n: number }>("SELECT count(*)::int AS n FROM platform_audit_log"))[0].n,
    dupOk: dup.filter((r) => r.status === "fulfilled").length,
    dupConflicts: dup.filter((r) => r.status === "rejected" && (r.reason as { status?: number }).status === 409).length,
    dupOtherErrors: dup.filter((r) => r.status === "rejected" && (r.reason as { status?: number }).status !== 409).map((r) => String((r as PromiseRejectedResult).reason)),
  }));
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });

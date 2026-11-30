/**
 * Child-process fixture for tests/signup-race.test.ts: runs against an empty, dedicated database (DATABASE_URL) and
 * fires concurrent account creations. Prints a JSON summary. Never run against a real database.
 */
import { createAccount } from "@/lib/auth/accounts";
import { query } from "@/lib/db";
import { verifyPlatformAudit } from "@/lib/platform/audit";

async function main() {
  if (!/test/i.test(new URL(process.env.DATABASE_URL!).pathname)) throw new Error("refusing: not a test database");
  // Without a bootstrap email nobody becomes platform owner, not even the very first account.
  delete process.env.NEXUS_PLATFORM_OWNER_EMAIL;
  const firstAccount = await createAccount({ email: "first@example.test", name: "First", passwordHash: "x", locale: "en", workspaceName: "F" });
  process.env.NEXUS_PLATFORM_OWNER_EMAIL = "Race7@Example.test"; // matched case-insensitively
  const results = await Promise.allSettled(Array.from({ length: 25 }, (_, i) =>
    createAccount({ email: `race${i}@example.test`, name: `R${i}`, passwordHash: "x", locale: "en", workspaceName: `W${i}` })));
  const dup = await Promise.allSettled(Array.from({ length: 10 }, () =>
    createAccount({ email: "same@example.test", name: "Same", passwordHash: "x", locale: "en", workspaceName: "S" })));
  const admins = await query<{ n: number }>("SELECT count(*)::int AS n FROM platform_roles WHERE role='owner'");
  const ownerEmail = await query<{ email: string }>("SELECT u.email FROM platform_roles p JOIN users u ON u.id=p.user_id");
  // The bootstrap email applies only while there is no owner: a later account with it is not granted again.
  await query("UPDATE users SET email='race7-old@example.test' WHERE email='race7@example.test'");
  const again = await createAccount({ email: "race7@example.test", name: "Again", passwordHash: "x", locale: "en", workspaceName: "A" });
  console.log(JSON.stringify({
    firstAccountAdmin: firstAccount.platformAdmin,
    bootstrapAuditEntries: (await query("SELECT 1 FROM platform_audit_log WHERE action='platform.role.granted' AND actor_label='bootstrap'")).length,
    auditIntact: (await verifyPlatformAudit()).ok,
    ownerEmails: ownerEmail.map((r) => r.email),
    secondBootstrapAdmin: again.platformAdmin,
    created: results.filter((r) => r.status === "fulfilled").length,
    adminFlags: results.filter((r) => r.status === "fulfilled" && r.value.platformAdmin).length,
    adminsInDb: admins[0].n,
    dupOk: dup.filter((r) => r.status === "fulfilled").length,
    dupConflicts: dup.filter((r) => r.status === "rejected" && (r.reason as { status?: number }).status === 409).length,
    dupOtherErrors: dup.filter((r) => r.status === "rejected" && (r.reason as { status?: number }).status !== 409).map((r) => String((r as PromiseRejectedResult).reason)),
  }));
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });

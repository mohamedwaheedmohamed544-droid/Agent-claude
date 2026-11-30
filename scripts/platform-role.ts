/**
 * Manages platform roles from the command line (the safest way to grant the first owner on a new deployment).
 *
 *   List:    DATABASE_URL=... npx tsx scripts/platform-role.ts list
 *   Grant:   DATABASE_URL=... npx tsx scripts/platform-role.ts grant <email> <owner|support|finance|readonly> --reason "<why>"
 *   Revoke:  DATABASE_URL=... npx tsx scripts/platform-role.ts revoke <email> --reason "<why>"
 *   Audit:   DATABASE_URL=... npx tsx scripts/platform-role.ts audit [limit]     (latest entries + integrity check)
 *   Unlock:  DATABASE_URL=... npx tsx scripts/platform-role.ts unlock <email> --reason "<why>"   (lifts a sign-in lockout)
 *
 * The user must already have an account. The last owner cannot be demoted or revoked. Every change is written to the
 * platform audit log (actor "cli") with the reason given.
 */
import { query, queryOne, transaction } from "@/lib/db";
import { grantPlatformRole, listPlatformRoles, revokePlatformRole } from "@/lib/platform/role-store";
import { isPlatformRole, PLATFORM_ROLES } from "@/lib/platform/roles";
import { listPlatformAudit, platformAudit, verifyPlatformAudit } from "@/lib/platform/audit";

async function userId(email: string) {
  const u = await queryOne<{ id: string }>("SELECT id FROM users WHERE email=$1", [email.trim().toLowerCase()]);
  if (!u) throw new Error(`No account with email ${email}`);
  return u.id;
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const args = process.argv.slice(2);
  const ri = args.indexOf("--reason");
  const reason = ri >= 0 ? args[ri + 1]?.trim() : undefined;
  const [cmd, email, role] = ri >= 0 ? args.filter((_, i) => i !== ri && i !== ri + 1) : args;
  const needReason = () => { if (!reason) throw new Error('A reason is required: --reason "<why>" (it is recorded in the platform audit log)'); };
  if (cmd === "list") {
    for (const r of await listPlatformRoles()) console.log(`${r.role.padEnd(9)} ${r.email}  (since ${r.grantedAt.toISOString()})`);
  } else if (cmd === "grant" && email && isPlatformRole(role)) {
    needReason();
    await grantPlatformRole({ userId: await userId(email), role, grantedBy: null, actorLabel: "cli", reason });
    console.log(`Granted ${role} to ${email}`);
  } else if (cmd === "revoke" && email) {
    needReason();
    await revokePlatformRole(await userId(email), { actorLabel: "cli", reason });
    console.log(`Revoked platform role of ${email}`);
  } else if (cmd === "unlock" && email) {
    // For an account kept locked by someone guessing its password (e.g. the owner's): lifts the lock now.
    needReason();
    const e = email.trim().toLowerCase();
    const id = (await queryOne<{ id: string }>("SELECT id FROM users WHERE email=$1", [e]))?.id ?? null;
    await transaction(async (c) => { // the unlock and its audit entry commit together
      await query("DELETE FROM login_failures WHERE email=$1", [e], c);
      await platformAudit({ actorLabel: "cli", action: "platform.account.unlocked", targetType: "user", targetId: id, reason, metadata: { email: e } }, c);
    });
    console.log(`Sign-in lockout lifted for ${e}`);
  } else if (cmd === "audit") {
    for (const e of (await listPlatformAudit({ limit: Number(email) || 20 })).reverse()) {
      console.log(`${e.occurredAt.toISOString()}  ${e.action.padEnd(32)} by ${e.actorLabel}${e.targetId ? `  target ${e.targetType}:${e.targetId}` : ""}${e.reason ? `  reason: ${e.reason}` : ""}`);
    }
    const v = await verifyPlatformAudit();
    console.log(v.ok ? `Integrity: OK (${v.checked} entries)` : `Integrity: FAILED at entry ${v.firstBadId}: ${v.problem}`);
    if (!v.ok) process.exitCode = 3;
  } else {
    console.error(`Usage: list | grant <email> <${PLATFORM_ROLES.join("|")}> --reason "<why>" | revoke <email> --reason "<why>" | unlock <email> --reason "<why>" | audit [limit]`);
    process.exitCode = 2;
  }
}
main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

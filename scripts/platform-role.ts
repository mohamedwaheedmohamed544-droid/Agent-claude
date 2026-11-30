/**
 * Manages platform roles from the command line (the safest way to grant the first owner on a new deployment).
 *
 *   List:    DATABASE_URL=... npx tsx scripts/platform-role.ts list
 *   Grant:   DATABASE_URL=... npx tsx scripts/platform-role.ts grant <email> <owner|support|finance|readonly>
 *   Revoke:  DATABASE_URL=... npx tsx scripts/platform-role.ts revoke <email>
 *
 * The user must already have an account. The last owner cannot be demoted or revoked.
 */
import { queryOne } from "@/lib/db";
import { grantPlatformRole, listPlatformRoles, revokePlatformRole } from "@/lib/platform/role-store";
import { isPlatformRole, PLATFORM_ROLES } from "@/lib/platform/roles";

async function userId(email: string) {
  const u = await queryOne<{ id: string }>("SELECT id FROM users WHERE email=$1", [email.trim().toLowerCase()]);
  if (!u) throw new Error(`No account with email ${email}`);
  return u.id;
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const [cmd, email, role] = process.argv.slice(2);
  if (cmd === "list") {
    for (const r of await listPlatformRoles()) console.log(`${r.role.padEnd(9)} ${r.email}  (since ${r.grantedAt.toISOString()})`);
  } else if (cmd === "grant" && email && isPlatformRole(role)) {
    await grantPlatformRole({ userId: await userId(email), role, grantedBy: null });
    console.log(`Granted ${role} to ${email}`);
  } else if (cmd === "revoke" && email) {
    await revokePlatformRole(await userId(email));
    console.log(`Revoked platform role of ${email}`);
  } else {
    console.error(`Usage: list | grant <email> <${PLATFORM_ROLES.join("|")}> | revoke <email>`);
    process.exitCode = 2;
  }
}
main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

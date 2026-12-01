/**
 * Admin panel maintenance from the command line (needs the production DATABASE_URL; run it from your own machine).
 *
 *   Status:      DATABASE_URL=... npx tsx scripts/admin-panel.ts status
 *   Reset 2FA:   DATABASE_URL=... npx tsx scripts/admin-panel.ts reset-2fa --reason "<why>"   (lost phone and recovery codes)
 *   Sign out:    DATABASE_URL=... npx tsx scripts/admin-panel.ts end-sessions --reason "<why>"
 *   Unlock:      DATABASE_URL=... npx tsx scripts/admin-panel.ts unlock <ip-address> --reason "<why>"   (panel sign-in lock)
 *   Unlock user: DATABASE_URL=... npx tsx scripts/admin-panel.ts unlock-user <email> --reason "<why>"  (customer sign-in lock)
 *   Audit:       DATABASE_URL=... npx tsx scripts/admin-panel.ts audit [limit]   (latest entries + integrity check)
 *
 * The panel's username and password are not stored anywhere: change them in Vercel (ADMIN_PANEL_USERNAME /
 * ADMIN_PANEL_PASSWORD) and redeploy; every existing panel session ends automatically. Every action here is written
 * to the platform audit log (actor "cli") with the reason given.
 */
import { query, queryOne, transaction } from "@/lib/db";
import { listPlatformAudit, platformAudit, verifyPlatformAudit } from "@/lib/platform/audit";
import { endAllAdminSessions, resetAdminMfa } from "@/lib/admin-panel/auth";

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const args = process.argv.slice(2);
  const ri = args.indexOf("--reason");
  const reason = ri >= 0 ? args[ri + 1]?.trim() : undefined;
  const [cmd, arg] = ri >= 0 ? args.filter((_, i) => i !== ri && i !== ri + 1) : args;
  const needReason = () => { if (!reason) throw new Error('A reason is required: --reason "<why>" (it is recorded in the platform audit log)'); };

  if (cmd === "status") {
    const m = await queryOne<{ enabled_at: Date | null }>("SELECT enabled_at FROM admin_panel_mfa WHERE id=1");
    const s = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM admin_panel_sessions WHERE expires_at > now()");
    const c = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM admin_panel_recovery_codes WHERE used_at IS NULL");
    console.log(`Two-step verification: ${m?.enabled_at ? `on since ${m.enabled_at.toISOString()}` : "not set up (it is set up at the next sign-in)"}`);
    console.log(`Unused recovery codes: ${c?.n ?? 0}`);
    console.log(`Open panel sessions: ${s?.n ?? 0}`);
  } else if (cmd === "reset-2fa") {
    needReason();
    await resetAdminMfa("", null, { label: "cli", skipCode: true, reason });
    console.log("Two-step verification removed. The next sign-in to the panel shows a new QR code to scan.");
  } else if (cmd === "end-sessions") {
    needReason();
    console.log(`Ended ${await endAllAdminSessions("cli", reason)} panel session(s).`);
  } else if ((cmd === "unlock" || cmd === "unlock-user") && arg) {
    needReason();
    const key = cmd === "unlock" ? `admin-panel:${arg.trim()}` : arg.trim().toLowerCase();
    await transaction(async (c) => { // the unlock and its audit entry commit together
      await query("DELETE FROM login_failures WHERE email=$1", [key], c);
      await platformAudit({ actorLabel: "cli", action: cmd === "unlock" ? "platform.admin.unlocked" : "platform.account.unlocked", reason, metadata: { key } }, c);
    });
    console.log(`Sign-in lock lifted for ${arg.trim()}`);
  } else if (cmd === "audit") {
    for (const e of (await listPlatformAudit({ limit: Number(arg) || 20 })).reverse()) {
      console.log(`${e.occurredAt.toISOString()}  ${e.action.padEnd(36)} by ${e.actorLabel}${e.targetId ? `  target ${e.targetType}:${e.targetId}` : ""}${e.reason ? `  reason: ${e.reason}` : ""}${e.ip ? `  ip ${e.ip}` : ""}`);
    }
    const v = await verifyPlatformAudit();
    console.log(v.ok ? `Integrity: OK (${v.checked} entries)` : `Integrity: FAILED at entry ${v.firstBadId}: ${v.problem}`);
    if (!v.ok) process.exitCode = 3;
  } else {
    console.error('Usage: status | reset-2fa --reason "<why>" | end-sessions --reason "<why>" | unlock <ip> --reason "<why>" | unlock-user <email> --reason "<why>" | audit [limit]');
    process.exitCode = 2;
  }
}
main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

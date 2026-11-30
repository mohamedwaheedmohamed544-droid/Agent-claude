/**
 * Sign-in lockout. Consecutive failed attempts for one email (wrong password or wrong MFA code) lock that email for a
 * while. Failures are tracked for every email, existing or not, so the lockout itself does not reveal which accounts
 * exist. A successful sign-in clears the counter.
 */
import { query, queryOne, transaction } from "../db";
import { AppError } from "../errors";
import { audit } from "../audit";
import { platformAudit } from "../platform/audit";
import { getPlatformRole } from "../platform/role-store";

export const MAX_FAILURES = 5;
export const LOCK_MINUTES = 15;
/** Failures older than this no longer count towards a lockout. */
const FAILURE_WINDOW_MINUTES = 15;

const norm = (email: string) => email.trim().toLowerCase();

/** Throws 429 account_locked while the email is locked. */
export async function assertNotLocked(email: string): Promise<void> {
  const r = await queryOne<{ minutes: number }>(
    "SELECT ceil(extract(epoch FROM locked_until - now()) / 60)::int AS minutes FROM login_failures WHERE email=$1 AND locked_until > now()",
    [norm(email)],
  );
  if (r) {
    throw new AppError(429, "account_locked", `Too many failed sign-in attempts. Try again in ${Math.max(1, r.minutes)} minute${r.minutes === 1 ? "" : "s"}.`, { retryAfterMinutes: Math.max(1, r.minutes) });
  }
}

/** Records one failed attempt; locks the email when the limit is reached. Returns true if this attempt locked it. */
export async function recordLoginFailure(email: string, ip?: string | null): Promise<boolean> {
  const e = norm(email);
  const locked = await transaction(async (c) => {
    const r = await queryOne<{ failures: number }>(
      `INSERT INTO login_failures(email, failures, last_failed_at) VALUES ($1, 1, now())
       ON CONFLICT (email) DO UPDATE SET
         failures = CASE WHEN login_failures.last_failed_at < now() - make_interval(mins => $2) THEN 1 ELSE login_failures.failures + 1 END,
         last_failed_at = now()
       RETURNING failures`, [e, FAILURE_WINDOW_MINUTES], c);
    if (r!.failures < MAX_FAILURES) return false;
    await query("UPDATE login_failures SET failures=0, locked_until=now() + make_interval(mins => $2) WHERE email=$1", [e, LOCK_MINUTES], c);
    return true;
  });
  if (Math.random() < 0.02) await pruneLoginFailures();
  if (locked) {
    const u = await queryOne<{ id: string; last_workspace_id: string | null }>("SELECT id, last_workspace_id FROM users WHERE email=$1", [e]);
    // Pending second-step challenges die with the lock, so they cannot be used once it expires either.
    if (u) await query("DELETE FROM mfa_challenges WHERE user_id=$1", [u.id]);
    await audit({ workspaceId: u?.last_workspace_id ?? null, userId: u?.id ?? null, actorType: "system", action: "auth.account_locked",
      metadata: { email: e, minutes: LOCK_MINUTES }, ip });
    if (u && (await getPlatformRole(u.id)) !== null) {
      await platformAudit({ actorLabel: "system", action: "platform.account.locked", targetType: "user", targetId: u.id, metadata: { minutes: LOCK_MINUTES }, ip });
    }
  }
  return locked;
}

/** Removes rows that no longer affect anything (unknown emails would otherwise accumulate). */
export async function pruneLoginFailures(): Promise<number> {
  return (await query("DELETE FROM login_failures WHERE last_failed_at < now() - interval '1 day' AND (locked_until IS NULL OR locked_until < now()) RETURNING 1")).length;
}

export async function clearLoginFailures(email: string): Promise<void> {
  await query("DELETE FROM login_failures WHERE email=$1", [norm(email)]);
}

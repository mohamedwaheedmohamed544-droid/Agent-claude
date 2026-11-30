# Platform roles

Super Admin blueprint, Phase 1 step 1. Platform roles control who can operate the platform itself. They are separate
from workspace roles: a workspace owner has no platform access, and a platform role gives no access to a customer's
workspace content.

| Role | Can |
| --- | --- |
| `owner` | Everything below, plus managing platform roles and encryption keys |
| `support` | View customers and platform health |
| `finance` | View customers and usage |
| `readonly` | View customers and platform health, no actions |

The exact permission matrix is in `src/lib/platform/roles.ts` (`PLATFORM_PERMISSIONS`). Server code checks permissions
with `requirePlatformPermission(user, "<permission>")`, never by comparing role names. A customer's `platformRole` is `null`.

## Granting the first owner

Signing up first no longer makes anyone an administrator. Use one of:

1. **Command line (recommended):** after the person has signed up,
   `DATABASE_URL=... npx tsx scripts/platform-role.ts grant <email> owner`.
2. **Bootstrap email:** set `NEXUS_PLATFORM_OWNER_EMAIL` before that person signs up. The account created with that exact
   email (case-insensitive) becomes owner, only while the platform has no owner. Sign-up has no email verification, so
   remove the variable once the owner exists, and prefer option 1 on a public deployment.

Other commands: `scripts/platform-role.ts list` and `scripts/platform-role.ts revoke <email>`.

## Guarantees

- The platform always keeps at least one owner: demoting or revoking the last owner is refused (409). Role changes run under
  one advisory lock, so two owners revoking each other at once leave exactly one owner.
- Existing deployments: migration 025 turns every user with the old `is_platform_admin` flag into an `owner`, so nobody
  gains or loses access. The old column is no longer read or written; it stays for a safe rollback.
- `isPlatformAdmin` in the session and `/api/auth/me` now means "has the owner role".

## Two-step verification (required for platform roles)

Phase 1 step 2. Any user can turn on two-step verification in Settings → Profile (an authenticator app such as Google
Authenticator, Microsoft Authenticator or 1Password, plus 10 one-time recovery codes). For platform roles it is mandatory:

- Platform permissions are usable only from a session that completed the second factor (`canUsePlatform` /
  `requirePlatformPermission` return 403 `mfa_required` otherwise). A platform user without MFA can still use their
  own workspace normally; only platform administration is blocked until they turn it on.
- MFA cannot be turned off while the user holds a platform role.
- Sessions of platform-role users last 12 hours (customers: 30 days).

**After deploying:** the existing owner must open Settings → Profile → Two-step verification and turn it on. Until then
`/api/admin/encryption` returns 403 `mfa_required` for them. Nothing else changes.

How it works:

- A correct password on an account with MFA returns `{ mfaRequired, challenge }` instead of a session. The challenge
  lasts 5 minutes and allows 5 attempts; `POST /api/auth/mfa/verify` with a code (or recovery code) creates the session.
- Codes are 6-digit TOTP (RFC 6238, 30-second steps, one step of drift allowed). A code cannot be reused: a step at or
  below the last accepted one is refused.
- Secrets are stored encrypted (`user_mfa.secret_enc`, included in key rotation). Recovery codes are stored as hashes.
- Turning MFA on signs out every other session. Turning it off needs the password and a current code.

## Sign-in lockout

Five consecutive failed attempts for one email (wrong password or wrong MFA code) within 15 minutes lock that email for
15 minutes (429 `account_locked`), even for the correct password. Failures are tracked for unknown emails in the same way,
so the lockout does not reveal which accounts exist. A successful sign-in clears the counter. Each lock is audited
(`auth.account_locked`). The earlier per-email and per-IP rate limits still apply.

## Not yet included

- Role changes are not yet written to an audit log. The platform audit log is Phase 1 step 3.

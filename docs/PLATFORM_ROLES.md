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

## Not yet included

- Role changes are not yet written to an audit log. The platform audit log is Phase 1 step 3.
- MFA for platform roles is Phase 1 step 2.

# Target-bound initialization of the `nexus-development` database (separately authorized)

- **Status:** procedure only. **Running it requires a separate, explicit owner authorization** naming the target fingerprint. It is not part of any deployment.
- **Scope:** the 46 repository migrations, `001…` through `044_shadow_pricing.sql`, applied once to the empty `nexus-development` database. Nothing else.
- **Pinned target:** fingerprint `93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe` (database `nexus_development`, migration role `nexus_preview_runner`), the target authorized for P2 (approval `NEXUS-P2-CP-20261205-01`; the entry's current shape in `config/migration-targets.json` — git branch `preview`, role-separated `migrationRoles`/`runtimeRoles` — is recorded there under `NEXUS-PREVIEW-BRANCH-20261207-02`, per the 2026-12-07 correction note in `DEV_DATABASE_INIT_PLAN.md` §2; same approved target, not a new or re-asked decision).
  - Initialization itself needs its **own, separate** authorization.
  - The pins below make every step refuse any other target or migration inventory **before connecting**.
- **Safeguards that stay in force:**
  - the shared migration guard, unchanged;
  - MIG-D1 B: the direct URL only;
  - per-file transactions and checksums;
  - the bounded lock wait;
  - no Production change;
  - `MIGRATE_ALLOW_NON_PRODUCTION` stays unset in Vercel.

## Why a temporary local-context authorization, not a Preview deployment

- The P2 entry is **Preview-only** and has no opt-in, so a Preview deployment never migrates (GD11).
- Enabling `MIGRATE_ALLOW_NON_PRODUCTION` in the Vercel Preview scope would migrate on **every** build of that branch, which is broader than needed.
- Instead, one run from the operator's machine, through the guard's local context (GD1). It needs a **separate, temporary entry**: the same fingerprint and role, contexts `["local"]`, added for the run and removed right after.

## Steps

**1. Preconditions**
- The P2 evidence is accepted (credential isolation by (a) or approved (b), see `DEV_DATABASE_INIT_PLAN.md` §3).
- The owner has separately authorized initialization of `93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe` (not yet given).

**2. Check the target is empty** (read-only; pinned to the exact target and inventory):

```bash
vercel env pull /tmp/dev.env --environment=preview --git-branch=personalization/cop-integration
```

```bash
npx tsx scripts/test-db/verify-migration-state.ts --env-file /tmp/dev.env --expect empty --expect-fingerprint 93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe --expect-count 46 --expect-last 044_shadow_pricing.sql
```

Expected: `"ok": true`, `"publicTables": 0`, `"appliedCount": 0`. Stop if not.

**3. Temporary authorization (local commit, never pushed).** Add to `config/migration-targets.json`:

```json
{ "label": "INIT-ONLY nexus-development (remove after initialization)",
  "fingerprint": "93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe",
  "endpoint": "direct",
  "contexts": ["local"],
  "roles": ["nexus_preview_runner"] }
```

**4. Run the runner once**, from the operator's machine with Vercel variables loaded only into this process. `VERCEL` must be unset.
- The pulled file holds both the dedicated pair and the integration-managed `DATABASE_URL*`. Off Vercel, the resolver refuses the dedicated variables as ambiguous and would otherwise read the integration's values.
- So the command copies the dedicated pair into `DATABASE_URL` / `DATABASE_URL_UNPOOLED` for this process only, then unsets the dedicated variables.
- The guard validates exactly the resulting `DATABASE_URL_UNPOOLED`, and the runner connects to exactly that.

```bash
set -a && . /tmp/dev.env && set +a && unset VERCEL VERCEL_ENV && export DATABASE_URL="$NEXUS_PREVIEW_DATABASE_URL" DATABASE_URL_UNPOOLED="$NEXUS_PREVIEW_DATABASE_URL_UNPOOLED" && unset NEXUS_PREVIEW_DATABASE_URL NEXUS_PREVIEW_DATABASE_URL_UNPOOLED && MIGRATION_CONTEXT=local MIGRATE_ALLOW_NON_PRODUCTION=1 MIGRATE_EXPECT_FINGERPRINT=93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe MIGRATE_EXPECT_COUNT=46 MIGRATE_EXPECT_LAST=044_shadow_pricing.sql npx tsx scripts/migrate.ts
```

Expected output:

```
[migration-guard] (DATABASE_URL_UNPOOLED) GD1 → run: approved isolated target (context: local)
[migrate] applying 001_…
…
[migrate] applying 044_shadow_pricing.sql
[migrate] done — 46 applied, 0 already up to date
```

**5. Verify** (read-only):

```bash
npx tsx scripts/test-db/verify-migration-state.ts --env-file /tmp/dev.env --expect complete --expect-fingerprint 93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe --expect-count 46 --expect-last 044_shadow_pricing.sql
```

Expected: `"complete": true`, `appliedCount: 46`, `last: "044_shadow_pricing.sql"`, and no missing, extra or mismatched checksums.

**6. Remove the temporary authorization** (revert the commit from step 3), and delete `/tmp/dev.env`:

```bash
rm /tmp/dev.env
```

**7. Report:**
- the outputs of steps 2, 4 and 5, which contain no URLs and no passwords;
- the commits of steps 3 and 6.

## Refusals built in

- **Runner pins** (`MIGRATE_EXPECT_FINGERPRINT`, `MIGRATE_EXPECT_COUNT`, `MIGRATE_EXPECT_LAST`), checked after the guard and before connecting:
  - any other target is refused;
  - a repository with more or fewer than 46 migrations is refused;
  - a last migration other than `044_shadow_pricing.sql` is refused.
  In every case nothing is applied (tested). The verifier applies the same pins before it reads anything.

- Run against Production (direct or pooled) → GD1 refusal.
- A pooled host as the "unpooled" URL → refusal.
- Mismatched `DATABASE_URL` / `DATABASE_URL_UNPOOLED` → GD2.
- Another role → refusal.
- Without the temporary entry → refusal.
- From a Vercel build → GD11, no migration.
- A second concurrent runner → bounded lock wait, then a failure with nothing applied.
- A failing file → its own transaction rolls back and nothing is recorded for it.

# Target-bound initialization of the `nexus-development` database (separately authorized)

- **Status:** procedure only. **Running it requires a separate, explicit owner authorization** naming the target fingerprint. It is not part of any deployment.
- **Scope:** the 46 repository migrations, `001…` through `044_shadow_pricing.sql`, applied once to the empty `nexus-development` database. Nothing else.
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
- The owner has authorized initialization of `<fingerprint>`.

**2. Check the target is empty** (read-only):

```bash
vercel env pull /tmp/dev.env --environment=preview --git-branch=personalization/cop-integration
```

```bash
npx tsx scripts/test-db/verify-migration-state.ts --env-file /tmp/dev.env --expect empty
```

Expected: `"ok": true`, `"publicTables": 0`, `"appliedCount": 0`. Stop if not.

**3. Temporary authorization (local commit, never pushed).** Add to `config/migration-targets.json`:

```json
{ "label": "INIT-ONLY nexus-development (remove after initialization)",
  "fingerprint": "<same fingerprint as the P2 entry>",
  "endpoint": "direct",
  "contexts": ["local"],
  "roles": ["<dedicated development role>"] }
```

**4. Run the runner once**, from the operator's machine with Vercel variables loaded only into this process. `VERCEL` must be unset. The guard validates exactly `DATABASE_URL_UNPOOLED`, and the runner connects to exactly that:

```bash
set -a && . /tmp/dev.env && set +a && unset VERCEL VERCEL_ENV && MIGRATION_CONTEXT=local MIGRATE_ALLOW_NON_PRODUCTION=1 npx tsx scripts/migrate.ts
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
npx tsx scripts/test-db/verify-migration-state.ts --env-file /tmp/dev.env --expect complete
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

- Run against Production (direct or pooled) → GD1 refusal.
- A pooled host as the "unpooled" URL → refusal.
- Mismatched `DATABASE_URL` / `DATABASE_URL_UNPOOLED` → GD2.
- Another role → refusal.
- Without the temporary entry → refusal.
- From a Vercel build → GD11, no migration.
- A second concurrent runner → bounded lock wait, then a failure with nothing applied.
- A failing file → its own transaction rolls back and nothing is recorded for it.

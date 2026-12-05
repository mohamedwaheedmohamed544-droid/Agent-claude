# Development and Preview database initialization plan (P2)

- **Status:** plan only. Nothing here has been run against Neon, and every step that writes to a Neon branch needs explicit owner authorization.
- **Production is never touched.** No production setting is changed.
- **Migrations stay disabled** (`MIGRATE_ALLOW_NON_PRODUCTION` unset).

## 1. What an authorized Preview needs

With P2 and no opt-in, an authorized Preview build **skips migrations** (GD11). So:
- the Preview database must already contain the schema at the level the branch's code expects;
- it must contain **no customer data** (evidence check);
- it must use a **dedicated credential** that production rejects (evidence check).

Today every pushed branch carries the same migrations as production (none of the COP branches adds a migration file). So the needed schema level is **production's current schema**.

## 2. Recommended initialization: schema without customer data

Choose the first option the current Neon plan supports, with no purchase. Each needs owner authorization, because it creates or replaces a non-production branch.

| # | Method | Schema | Data | Credential |
|---|---|---|---|---|
| **I-1** | **Neon schema-only branch** of `production`, named `preview/<git branch>` (or used as a sanitized `vercel-dev` parent) | Exact production schema | **None** | Create a dedicated role on the new branch; do not reuse the copied owner role |
| I-2 | Empty branch, then the guarded migration runner with explicit, one-off authorization (`MIGRATE_ALLOW_NON_PRODUCTION=1` for that target only, from an operator machine with `MIGRATION_CONTEXT` unset and Vercel variables) | Built by `db/migrations/*` | None | Dedicated role |
| I-3 | Existing data-bearing Preview branch, sanitized | Kept | Customer rows removed with `scripts/reset-accounts.ts`. **Destructive and irreversible on that branch.** Run the dry run first (counts only); the deletion only with written authorization. | Reset or create the dedicated role |

**Recommended: I-1.** It needs no migration run and no deletion, and contains no customer data from the start.
- If schema-only branching is not on the current plan: **I-2**. It is the only option that never copies production rows.
- **I-3** is the last resort, because the copied data existed on that branch before sanitizing.

**For each method, the operator then:**
1. sets the branch-specific Vercel variables (`DATABASE_URL` pooled, `DATABASE_URL_UNPOOLED` direct) for that Git branch only, with the dedicated role;
2. runs `scripts/test-db/preview-target-evidence.ts` (see `GD8_OPERATOR_ACTIONS.md`);
3. sends the report.

## 3. Test data in a Preview

Synthetic only. A reviewer creates accounts through the Preview's normal sign-up. No production export and no copy of customer rows is used. The application's onboarding creates the workspace, the minimal workforce and the office.

## 4. When a branch adds a migration (PR-1.2 onward)

Under GD11 an authorized Preview stays at its current schema. A branch with migration 045 therefore needs one of these, as an owner decision for that PR:
- **(a)** a one-off opt-in for that Preview target only: `MIGRATE_ALLOW_NON_PRODUCTION=1` in that branch's Preview scope, so GD10 runs the migration on the isolated direct URL;
- **(b)** I-2 for that branch.

Pushing a migration-bearing branch also requires BLK-16 to be verified (§12).

## 5. From report to deployment

1. The operator sends the JSON report from `preview-target-evidence.ts` (it contains `directHost`, so the fingerprint can be recomputed).
2. I run `npx tsx scripts/test-db/apply-preview-target.ts --report report.json`. It:
   - recomputes the fingerprint independently;
   - checks every evidence check and the exact P2 shape;
   - simulates the guard: the authorized Preview gives GD11 (78, build without migration); an explicit migration, another branch, a recreated endpoint and another role are refused; mismatched URLs give GD2.
3. Only if all of that passes do I write the entry (`--write`), commit locally and rebuild the QA package.
4. After the owner approves, a single push deploys. Expected Vercel log:

```
[migration-guard] (DATABASE_URL_UNPOOLED) GD11 → skip: isolated target without opt-in: build only (context: preview)
[vercel-build] built without migration (guard skip)
```

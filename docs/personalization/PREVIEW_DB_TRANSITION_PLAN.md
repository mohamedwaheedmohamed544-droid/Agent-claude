# Preview database transition plan — round 2 (2026-12-07): code done, operator steps remain

Round 1 of this plan (QA finding: the `preview`-branch Neon database was production-derived, `neondb` on
`ep-noisy-waterfall-be5bhk4q…`, 10 `users`/10 `workspaces` rows present) was correctly rejected as "another
conceptual plan." This revision reflects that **the code/config side is now actually done** — committed, not
merely proposed — and narrows what's left to the operator actions only code running against a live database can
do, which this patch does not do.

**Owner decision, no longer open:** one repository (`Agent-claude`), one permanent branch (`preview`), one
database (`nexus_development`), no shared access with `personalization/cop-integration`.

## Done in this patch (committed, not pushed — see the commit for the full diff)

- `config/migration-targets.json`: both prior Preview entries removed — `preview/personalization/cop-integration`
  and the `neondb`/`nexus_preview_branch_runner` entry. Replaced with **one** entry, `gitRefs: ["preview"]` only,
  fingerprint `93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe` (`nexus_development`), with
  `migrationRoles: ["nexus_preview_runner"]` and `runtimeRoles: ["nexus_preview_runtime"]` — two separate roles,
  not one shared role for both jobs.
- `src/lib/db-env.ts` / `scripts/migration-guard.ts`: the resolver now validates the migration (direct) role and
  the runtime (pooled) role independently, and explicitly refuses a pair that reuses the same role for both. An
  unregistered Preview branch (no entry names its exact git ref) no longer falls back to standard
  `DATABASE_URL`/`DATABASE_URL_UNPOOLED` at all, for either migrations or the live app's runtime connection —
  previously only the migration guard refused; `runtimeDatabaseUrl()` had no such check.
- `tests/db-env.test.ts`: updated and extended to cover both of the above (see "Implementation and test
  evidence" in the main response).
- `scripts/test-db/preview-role-separation.sql`: prepared, not run — creates `nexus_preview_runtime` and rotates
  `nexus_preview_runner`'s password.
- `.github/workflows/preview-db-init.yml` (superseded `preview-db-init-check.yml`, a dry-check-only version from
  an earlier round, now deleted): triggers on push to `preview`, gated behind a required-reviewer GitHub
  Environment (`preview-database-init`) applied directly to the job that touches the migration secret, with a
  durable, git-tag-based one-time-consumption record, concurrency protection and rerun rejection. Actually runs
  the migration (`scripts/migrate.ts`), not a dry check — see the main response for the full safeguard mapping.

## What is true right now, before any operator step below runs

The committed config names roles (`nexus_preview_runner` for migrations, `nexus_preview_runtime` for runtime)
that **do not fully match live reality yet**: `nexus_preview_runtime` does not exist, and the live
`NEXUS_PREVIEW_DATABASE_URL`/`_UNPOOLED` Vercel variables for `gitBranch: preview` still point at the retired
`neondb`/`nexus_preview_branch_runner` pair. **This means `preview`'s build will fail closed (GD8) until the
steps below are done — the intended, safe state**, not a regression: no database access happens on an
inconsistent configuration.

## Remaining operator steps (live infrastructure; this session does not execute these)

1. Run `scripts/test-db/preview-role-separation.sql` (step 1 and 2) on `nexus_development`'s own, independent
   Neon branch — this project's own architecture calls it the **`development`** Neon branch; it is NOT a Neon
   branch named after, or auto-derived from, the git branch `preview` (that would be a different, separate
   branch — the one holding the now-retired `neondb`/`nexus_preview_branch_runner` target). The `preview` git
   branch's Vercel build is simply being pointed AT this pre-existing, independent `development` Neon branch;
   the Neon branch itself keeps its own name and identity regardless of which git branch's config references
   it. Creates `nexus_preview_runtime`, rotates `nexus_preview_runner`'s password. Two new passwords result;
   they do not appear anywhere in this repository.
2. In Vercel, for the `agent-claude` project: delete `NEXUS_PREVIEW_DATABASE_URL`/`_UNPOOLED` scoped to
   `gitBranch: personalization/cop-integration` (retiring that branch's access, per the owner's decision) and
   the pair scoped to `gitBranch: preview` that still points at `neondb` (retiring the production-derived
   target). Create **only** `NEXUS_PREVIEW_DATABASE_URL` (the pooled/runtime one) scoped to `gitBranch: preview`,
   using the NEW `nexus_preview_runtime` role and its new password. **Do not add `NEXUS_PREVIEW_DATABASE_URL_UNPOOLED`
   to Vercel at all** (2026-12-07, F04: actual credential isolation) — the migration-capable `nexus_preview_runner`
   credential must exist only as a secret of the GitHub `preview-database-init` Environment (step 2b), never in
   Vercel. The resolver was changed to accept exactly this shape: the pooled variable present with the direct
   one genuinely absent (not malformed) resolves successfully for runtime use, with migrations correctly
   unreachable (GD9) rather than refused as a misconfiguration (GD8) — verified directly, see the main response.
2b. In GitHub, create the `preview-database-init` Environment (Settings → Environments) with required
   reviewers, and add **both** `NEXUS_PREVIEW_DATABASE_URL` and `NEXUS_PREVIEW_DATABASE_URL_UNPOOLED` as that
   environment's own secrets (not repository-wide Actions secrets) — using the same new `nexus_preview_runtime`/
   `nexus_preview_runner` credentials as step 2, respectively.
3. Run `scripts/test-db/preview-role-separation.sql` step 3 (commented out, deliberately) on the `neondb`
   database, the `preview` git branch's own Neon branch (a different branch from `nexus_development` — do not
   run this on `nexus_development`) — rotates or drops the now-fully-retired `nexus_preview_branch_runner`
   role, so any historical deployment that captured its old password can no longer authenticate.
4. Verify: redeploy `preview`, confirm the build reaches **`GD9`** ("no migration URL: build only, no migration
   runner") — NOT `GD11`. `GD11` is what the separate GitHub Actions initialization job sees, because it holds
   BOTH credentials; Vercel holds only the runtime one, so its build takes the different, pooled-only code path
   added in this correction and must show GD9, never GD11 or GD8. Confirm the app itself connects and serves
   traffic correctly with the new runtime role, confirm `main` is untouched throughout.
5. Decide what happens to the orphaned `neondb` Neon branch itself (delete it, or leave it) — a Neon-console
   decision, independent of steps 1–4.

## Known gap, not addressed in this round

`scripts/test-db/apply-preview-target.ts` (the operator tool that checks a proposed `config/migration-targets.json`
entry against gathered evidence before it's committed) still assumes the old single-`roles` schema
(`e.roles`/`id.role`, one identity) — it was not redesigned for the `migrationRoles`/`runtimeRoles` pair in this
round, since that's a larger, separate change to the evidence-gathering pipeline
(`preview-target-evidence.ts`) than this correction's scope. Flagging this explicitly rather than leaving it
silently stale: re-running that tool against the new entry shape will currently report false problems.

## What this plan does **not** do

- Does not touch `main`.
- Does not delete, reset, sanitize, or run any migration against any database.
- Does not merge any branch.
- Does not push, deploy, rotate a credential, or change a Vercel setting — all of that is listed above as
  operator steps, explicitly not executed here.

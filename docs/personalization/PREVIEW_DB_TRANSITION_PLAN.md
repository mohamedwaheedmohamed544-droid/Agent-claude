# Preview database transition plan (read-only — not implemented)

Prepared in response to the 2026-12-07 QA finding that the current `preview`-branch Neon database
(`neondb` on `ep-noisy-waterfall-be5bhk4q…`, role `nexus_preview_branch_runner`) is production-derived and
failed isolation acceptance (10 `users`, 10 `workspaces` rows present). **Nothing below has been executed.**
No database has been modified, deleted, reset, sanitized or migrated. No Neon or Vercel setting has changed as
a result of this plan.

## Goal

Move `preview` exclusively onto the already-approved, independently-managed `nexus_development` database
(fingerprint `93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe`, the one `personalization/cop-integration`
already uses), and retire the production-derived `neondb` target from `preview` entirely.

## Steps (proposed order; each needs separate explicit owner go-ahead before it runs)

1. **Audit current access.** Confirm every place `nexus_development`'s credentials are known to Vercel: today
   that's `NEXUS_PREVIEW_DATABASE_URL`/`_UNPOOLED` scoped to `gitBranch: personalization/cop-integration` only.
   Confirm no other branch or deployment currently has them.
2. **Retire `personalization/cop-integration`'s access first**, before any reassignment — delete those two
   Vercel env vars (`gitBranch: personalization/cop-integration`) and remove its entry's active use. This branch
   itself, and all its commits, are preserved in Git regardless; only the credential binding is removed.
3. **Reassign to `preview`**: create `NEXUS_PREVIEW_DATABASE_URL`/`_UNPOOLED` scoped to `gitBranch: preview`
   with `nexus_development`'s connection strings (the role stays `nexus_preview_runner`, already approved).
4. **Remove the production-derived target from `preview`**: delete the two `NEXUS_PREVIEW_DATABASE_URL*`
   variables currently scoped to `gitBranch: preview` (the `neondb`/`nexus_preview_branch_runner` pair), and
   remove the corresponding `gitRefs: ["preview"]` entry just added to `config/migration-targets.json` (replace
   it with an entry pointing at the `nexus_development` fingerprint instead, or extend that existing entry's
   `gitRefs` to include `"preview"` — a decision for whoever approves this step, since it reintroduces the
   two-branches-one-database question already raised once in this conversation).
5. **Verify**: redeploy `preview`, confirm `GD11 → skip` against the new target, confirm the build succeeds,
   confirm `main` is untouched throughout.
6. **Decide what happens to the orphaned `neondb` Neon branch** (delete it, or leave it as Vercel's own
   auto-managed artifact of the `preview` git branch) — a Neon-console decision, not a Vercel/Git one.

## What this plan does **not** do

- Does not touch `main`.
- Does not delete, reset, sanitize, or run any migration against any database.
- Does not merge any branch.
- Does not implement the `personalization/*` branches any differently than they already are — all are
  preserved exactly as committed.

## Open question for the owner

Step 4's two options (share `nexus_development` across `preview` and `cop-integration`, vs. keep them as
separate entries pointing at the same fingerprint with different `gitRefs`) have different audit implications
and should be decided explicitly before execution, not inferred.

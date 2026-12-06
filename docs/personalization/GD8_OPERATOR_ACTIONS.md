# GD8 on Preview: remaining operator actions and evidence (P2)

- **Why every Preview deployment fails at GD8.** The latest failure is at `fc2590f`. `config/migration-targets.json` authorizes **no** Neon Preview target. That is correct and intended until the evidence below is reviewed. **The code side is complete.** Nothing more can be done in the repository without the operator's evidence.
- **No deployment until verified.** Every push to a branch makes Vercel build a Preview, so no branch is pushed until the owner has reviewed the evidence and authorized the entry.
  - The Node pin and this document are **committed locally on `personalization/cop-integration` and not pushed**.
  - The first push after authorization is the verification deployment.

## Step 1. Evidence (operator, read-only)

You need: Vercel CLI access to the project, Neon Console access to the "Claude agent" project, and a checkout of `personalization/cop-integration` with `npm ci` done.

**1.1 Pull the Preview variables for that branch** into a temporary file outside any repository:

```bash
vercel env pull /tmp/cop-integration.env --environment=preview --git-branch=personalization/cop-integration
```

**1.2 Find Production's direct host.** Neon Console → branch `production` → Connect → *direct* connection, host only (`ep-….aws.neon.tech`, without `-pooler`). Do not copy its password.

**1.3 Run the evidence tool:**

```bash
npx tsx scripts/test-db/preview-target-evidence.ts --env-file /tmp/cop-integration.env --git-ref personalization/cop-integration --production-direct-host <production direct host>
```

**1.4 Delete the file:**

```bash
rm /tmp/cop-integration.env
```

**1.5 Record the lineage.** Neon Console → branch `preview/personalization/cop-integration`: record its **parent** and creation time.

**Send:** the JSON report from 1.3 (it includes the non-secret direct host, so the fingerprint can be recomputed independently) and the lineage from 1.5. The report contains no URL and no password.

## Step 2. What the report must show

| Check in the report | Required | If it fails |
|---|---|---|
| both variables present | `DATABASE_URL` and `DATABASE_URL_UNPOOLED` in that Preview scope | Add the Neon integration's unpooled variable for that branch (Vercel setting; owner approval) |
| same database, role and endpoint | consistent | Fix the branch-specific variables so both come from the same Neon branch |
| direct host | `DATABASE_URL_UNPOOLED` is not `-pooler` | Use the integration's unpooled URL |
| dedicated role | not `neondb_owner` | **A. Dedicated role** (below) |
| separate endpoint | Preview endpoint ≠ production endpoint | The variables point at production. Do not proceed. |
| connected identity | database and user match | Investigate (wrong credential) |
| no customer data | `users = 0`, `workspaces = 0` | **B. Clean Preview database** (below) |
| credential rejected by production | `authentication rejected (28P01)` | **A.** A result of "inconclusive" means: rerun with the correct production direct host and network access |
| lineage (1.5) | parent is not `production` | **B** |

**Expected today:** Neon branches copy their parent's roles, passwords and data. If `preview/personalization/cop-integration` descends from `production`, the role, data and credential checks will fail, and A and B are needed.

## Step 3. Remediation, only with explicit owner approval

These change **only** the Preview branch, never production. They are **not** performed by this work.

- **A. Dedicated role.** On branch `preview/personalization/cop-integration` only:
  - create a role (e.g. `preview_cop_integration`) with its own password;
  - grant it ownership or privileges on the app schema;
  - set that branch's Vercel `DATABASE_URL` and `DATABASE_URL_UNPOOLED` to use it.

  Then rerun step 1.
- **B. Clean Preview database.** Data copied from production cannot be removed from that branch without resetting or deleting it, and that needs authorization. Options:
  - **(B1)** create the Preview branch from a sanitized or schema-only `vercel-dev` (only if the current Neon plan allows it, with no purchase), then repoint the variables;
  - **(B2)** accept that this Preview is not authorized: it keeps failing at GD8, or uses option P1 (remove `DATABASE_URL_UNPOOLED` from that scope, so it builds without migrating).

## Step 4. Authorization and the single verification deployment

1. When every check passes, the report contains `proposedEntry`.
2. The owner explicitly authorizes it.
3. I verify it with `scripts/test-db/apply-preview-target.ts`. That recomputes the fingerprint and simulates GD11 and the refusals. I then write the entry unchanged to `config/migration-targets.json` and commit locally. See also `DEV_DATABASE_INIT_PLAN.md`.
4. Push (this deploys). Expected Vercel log:

```
[migration-guard] (DATABASE_URL_UNPOOLED) GD11 → skip: isolated target without opt-in: build only (context: preview)
[vercel-build] built without migration (guard skip)
```

`MIGRATE_ALLOW_NON_PRODUCTION` stays unset, so no migration runs. An explicit migration on that Preview still fails (tested).

## Non-blocking build warnings

| Warning | Disposition |
|---|---|
| Node.js not pinned | **Fixed (local commit).** `engines.node` is `22.x`, matching the tested 22.23.5 and the CI workflow's `node-version: 22`; also in `package-lock.json`. `.nvmrc` = `22` for local tools. Vercel uses `engines.node` for the build and runtime major. Verified: a clean `npm ci` gives no engine warning, and `npm run build` passes. **Owner check:** Vercel → Settings → General → Node.js Version should be 22.x; `engines` takes precedence, but keep them aligned. |
| Deprecated npm `cache-dir` configuration | **Not in the repository:** no `.npmrc`, and no `cache-dir` in `package.json`, scripts or CI. It comes from the Vercel side: an environment variable such as `NPM_CONFIG_CACHE_DIR` / `npm_config_cache_dir`, or a custom Install Command with `--cache-dir`. **Owner check:** Vercel → Settings → Environment Variables and Build & Development → Install Command. If one sets `cache-dir`, remove it or replace it with `npm_config_cache`. If neither does, the platform emits it and no action is needed. Send me the exact warning line if it persists. |
| esbuild install script | **Not needed, so not authorized.** esbuild 0.28.2 (via `tsx` and `vite`) gets its binary from the `@esbuild/linux-x64` optional package, which `package-lock.json` pins with an integrity hash. Verified: with **all** install scripts disabled (`npm ci --ignore-scripts`), `tsx` and the esbuild API work. The script (`install.js`) only re-checks the binary version, and if the platform package is missing it falls back to an `npm install` subprocess or a direct registry download that is **not** covered by the lockfile's integrity check. Leaving it blocked is the safer setting. **If a tool requires an explicit decision, deny it.** If an allow is ever needed, scope it to exactly `esbuild@0.28.2`, never all scripts. |

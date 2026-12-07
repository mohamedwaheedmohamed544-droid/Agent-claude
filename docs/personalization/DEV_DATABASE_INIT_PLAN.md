# Development database plan (P2): the existing `nexus-development` project

- **Decision (owner):** use the **already-created, empty Neon project `nexus-development`**.
  - Do **not** create another database project or branch.
  - Do **not** copy Production data.
- **Restrictions:** no push, no deployment, no migration, no Production change and no new infrastructure is authorized by this plan.
- **Normal deployments:** `MIGRATE_ALLOW_NON_PRODUCTION` stays **unset**.

## 1. Facts this plan relies on (from the owner's live inspection)

- `nexus-development` is a separate Neon project. It is empty: no customer data, no schema.
- Its dedicated development role is **absent from Production** (verified on the control plane).
- The `personalization/cop-integration` Preview variables point at its database:
  - `DATABASE_URL` is the pooled URL, for the application at runtime;
  - `DATABASE_URL_UNPOOLED` is the direct URL, for migrations.
- **Not yet executed:** the direct login test (the development credential against Production). See section 3.

## 2. Authorization entry (P2)

- **Status:** **applied locally** with approval `NEXUS-P2-CP-20261205-01` (control-plane evidence, **not** an executed authentication test). Fingerprint `93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe`. See `P2_COP_INTEGRATION_EVIDENCE.md`.
- **Shape at the time of P2 (now superseded in form, not in substance — see note below):**

```json
{ "label": "preview/personalization/cop-integration",
  "fingerprint": "<recomputed: sha256 of <direct host>:<port>/<database>>",
  "endpoint": "direct",
  "contexts": ["preview"],
  "roles": ["<dedicated development role>"],
  "gitRefs": ["personalization/cop-integration"] }
```

- **2026-12-07 correction (stale-documentation pass):** this section describes the entry's ORIGINAL shape at
  P2. Since then, two things changed in `config/migration-targets.json` for this same, still-approved target
  (fingerprint `93d729f9…` unchanged): (1) the git branch was renamed `personalization/cop-integration` →
  `preview`, and (2) the single `roles` field was replaced by the role-separation correction's
  `migrationRoles`/`runtimeRoles` split (see `PREVIEW_DB_TRANSITION_PLAN.md`). The entry currently live in
  `config/migration-targets.json` records a NEW approval reference, `NEXUS-PREVIEW-BRANCH-20261207-02`, for
  this updated shape — it is not re-approving the same decision under a new name by mistake; it is the
  record of the form the already-approved decision took after the role-separation and branch-rename work. The
  original `NEXUS-P2-CP-20261205-01` approval and evidence above remain the valid basis for the substance of
  the decision (this target, this database, this role lineage) and are not superseded or re-asked.

- **Before writing it**, `scripts/test-db/apply-preview-target.ts`:
  - recomputes the fingerprint from the evidence's direct host, port and database;
  - checks the entry's exact shape;
  - simulates the guard: GD11 for the authorized build; refusals for an explicit migration, another branch, a recreated endpoint and another role; GD2 for mismatched URLs.

## 3. Remaining evidence: credential isolation

Pick one.

**(a) Direct login test (recommended; smallest step).** On the operator's machine, read-only. Only the role and password of the development URL are used. No query runs and nothing is read:

```bash
vercel env pull /tmp/dev.env --environment=preview --git-branch=personalization/cop-integration
```

```bash
npx tsx scripts/test-db/credential-isolation-check.ts --env-file /tmp/dev.env --production-direct-host <Production direct host, without -pooler> --production-database neondb
```

```bash
rm /tmp/dev.env
```

- **Pass:** `"result": "rejected"` (SQLSTATE `28P01`/`28000`).
- **Fail:** `AUTHENTICATED` (a shared credential).
- Anything else (DNS, TLS, timeout, `3D000`) is **inconclusive**, not a pass.
- Production's database name is `neondb`. The earlier tool used the development database's name, which is now corrected.

**(b) Control-plane evidence (owner-approved alternative).**
- **Evidence:** the Neon Console or API roles list of Production's `production` branch, showing the dedicated role **absent**; plus the project, the branch and the inspection time.
- **Argument:** Neon authenticates per role on each compute endpoint, so a role that does not exist on Production cannot log in there.
- **Accepted only with an explicit approval reference:**

```bash
npx tsx scripts/test-db/apply-preview-target.ts --report report.json --control-plane-approval "<owner approval reference>"
```

  The reference is recorded in the output and the commit. The approval does not excuse any other failed check: data, endpoint, role or URL consistency.

## 4. Schema initialization (separately authorized)

The database is empty. An authorized Preview skips migrations (GD11), so its schema must be created **once**, by the target-bound procedure in `MIGRATION_INIT_PROCEDURE.md`:
- 46 migrations, through `044_shadow_pricing.sql`;
- only on that target;
- with a temporary, single-purpose authorization that is removed afterwards.

Until then, a deployed Preview would build but find no tables at runtime.

## 5. Test data

Synthetic only, created through the Preview's normal sign-up. No Production export and no copied rows.

## 6. Later migrations (PR-1.2 onward)

Each new migration for this database is applied by the same target-bound procedure, as a separate authorization, and only after BLK-16 and the PR's decisions. Normal deployments keep `MIGRATE_ALLOW_NON_PRODUCTION` unset.

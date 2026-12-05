# Preview database authorization, MIG-D1 option B and data privacy

- **Status:** design and code prepared for owner approval. **Nothing here changes a Vercel or Neon setting.** Non-production migrations stay disabled: no `MIGRATE_ALLOW_NON_PRODUCTION` is set anywhere, and every Preview build keeps failing closed at GD8 until a target is approved.
- **Inputs:**
  - the owner's independently verified findings: Neon project "Claude agent", branches `production`, `vercel-dev` and one `preview/<git branch>` per pushed branch, each with its own compute endpoint; Vercel branch-specific `DATABASE_URL` / `DATABASE_URL_UNPOOLED` created by the Neon integration, plus general ones for Production, Preview and Development; PostgreSQL 18;
  - COP V7.5 §6.5.
- **Not verified by me:** this workspace has no access to the Vercel or Neon accounts. Every statement about the real configuration below is either the owner's finding or a step for the operator.

## 1. MIG-D1 option B (implemented on `personalization/pr-0.11-migration-guard`, awaiting approval)

| Rule | Implementation |
|---|---|
| Runtime uses the pooled `DATABASE_URL` | Unchanged (`src/lib/db.ts`) |
| Migrations use **only** `DATABASE_URL_UNPOOLED` on Vercel | `migrationUrl()` in `scripts/migration-guard.ts`. On Vercel the pooled `DATABASE_URL` is never a migration target, even when it is the only variable set. |
| The guard validates exactly the connection the runner uses | The guard and `scripts/migrate.ts` both call `migrationUrl()`; the runner connects only to its result. The guard's log line names the variable it validated, e.g. `[migration-guard] (DATABASE_URL_UNPOOLED) GD8 → FAIL …`. |
| Build-triggered and direct invocations follow identical rules | Same function, same configuration; tested over Production, Preview and local cases |
| Consistency | If both variables are set, they must name the same database: same database name, same role, and the same Neon endpoint (the pooled host may differ only by `-pooler`). Otherwise GD2 for both invocations. |
| Direct endpoint only | An "unpooled" variable that is actually a `-pooler` host is refused (GD6, GD1, GD10) |
| Per-file transactions and checksums | Unchanged |
| Production environment variables | Not changed. Option B needs `DATABASE_URL_UNPOOLED` in the Production scope; the Neon integration normally provides it (operator step O-2). |

Off Vercel (local and CI), `DATABASE_URL_UNPOOLED` wins when set, otherwise `DATABASE_URL`: the local disposable databases are direct.

## 2. Preview authorization

### 2.1 The relationship that must hold

```
Vercel deployment (VERCEL_ENV=preview)
  └─ Git branch            VERCEL_GIT_COMMIT_REF = R
      └─ Neon project      "Claude agent" (one approved project id)
          └─ Neon branch   preview/R   (child of an approved parent, never production)
              └─ endpoint  ep-…        (direct host = DATABASE_URL_UNPOOLED host; pooled = same id + "-pooler")
                  └─ database / role   (role password distinct from production's)
```

### 2.2 What can be verified, and from where

| Link | Build-time evidence available today | Trustworthy? |
|---|---|---|
| Vercel environment, Git branch | `VERCEL_ENV`, `VERCEL_GIT_COMMIT_REF` | Reported by the platform. Anyone who can edit the project's environment variables or run a CLI build can influence them (A-29). |
| Variable → Neon branch | None in the build. The URLs carry only host, role and database. | No. A hostname inside `neon.tech` proves nothing about which project, branch or parent it belongs to. |
| Neon branch → project, parent, name | Neon API (`GET /projects/{id}/branches`, `/endpoints`) | Yes, **if** the build holds a Neon API key. That key would be a powerful secret inside every Preview build, and Preview code is any pushed branch. |
| Credential isolation | Nothing at build time. A Neon branch **copies its parent's roles and passwords**. | Can only be established by operator action: reset or create roles, then test that the credential fails against production. |
| Data content | Only by connecting and inspecting | Must be checked by the operator, without reading customer records (section 4) |

**Conclusion.** Trustworthy fully dynamic verification is **not possible with the existing infrastructure**:
- the variable-to-branch link would need a Neon API key exposed to Preview builds;
- credential isolation cannot be verified at build time at all.

### 2.3 Proposed mechanism: explicitly authorized static targets, bound to their Git branch (implemented)

Each Preview database allowed to migrate is a reviewed entry in `config/migration-targets.json`:

```json
{ "label": "preview/personalization/cop-integration",
  "fingerprint": "<sha256 of direct host:port/database>",
  "endpoint": "direct",
  "contexts": ["preview"],
  "roles": ["<branch-specific migration role>"],
  "gitRefs": ["personalization/cop-integration"] }
```

**What each part does:**
- **Branch binding (`gitRefs`):** the target is valid only for a deployment of that Git branch. Another branch reusing the same variables fails GD8. Wildcards are rejected.
- **Recreation:** a deleted and recreated Neon branch gets a new endpoint id, so the fingerprint changes and the build **fails closed (GD8)** until the new identity is reviewed and approved. **Deletion** works the same way.
- **Role binding:** a credential for another role fails.
- **Opt-in still required:** `MIGRATE_ALLOW_NON_PRODUCTION=1` in that Preview scope. It stays unset until isolation is verified.

**Trade-off.** Every new Preview branch that should migrate needs one reviewed configuration entry. Preview branches that never migrate need nothing; their builds simply fail at GD8 while they have a database URL (section 2.4).

### 2.4 Preview builds that should not migrate

The guard's decision table (§6.5) **fails** a Preview build whose migration URL is not an approved isolated target (GD8). That is why every Preview deployment fails today. Building a Preview **without** migrating needs either of these:
- **(P1) no `DATABASE_URL_UNPOOLED`** in that Preview scope. Then GD9 builds without migrating, and the app still uses the pooled `DATABASE_URL` at runtime. This is the smallest change, and it requires the Preview's pooled database to be acceptable for runtime use (section 4).
- **(P2)** an approved static target (2.3) without opt-in: GD11 builds without migrating.

Neither is applied. Both are operator actions for the owner to approve (section 5).

### 2.5 Optional later: attested dynamic verification (not implemented)

If the owner wants automatic Preview migrations later:
1. A Neon **project-scoped, read-only** API key, available only to the migration step (not to the runtime). Its existence and scope must be confirmed on the current plan, with no purchase.
2. The guard queries the Neon API and checks:
   - the project id equals the approved one;
   - a branch named `preview/<VERCEL_GIT_COMMIT_REF>` exists, is not the default branch, and its parent is the approved sanitized parent;
   - its endpoint's direct host equals the `DATABASE_URL_UNPOOLED` host;
   - the role exists on that branch.
3. Credential isolation would still rest on the parent having its own passwords (section 4).

This is a separate decision (**PV-D1**) because it puts a secret into Preview builds.

## 3. PostgreSQL 18

- **Production and Preview:** the owner reports Neon on PostgreSQL 18.
- **Local regression:** it ran on PostgreSQL 16.15 until now. Those results are **not** PostgreSQL 18 certification.
- **PostgreSQL 18 run:** this workspace cannot reach the PostgreSQL apt repository (blocked by the network policy), but it can run the public `pgvector/pgvector:pg18` image.
  - `scripts/test-db/pg18-docker.sh` stops the local PostgreSQL 16 cluster, starts PostgreSQL 18 with pgvector on 127.0.0.1:5432, and runs the same provisioning script inside it.
  - Results are in the test report (run #29). The `extensions` schema provides `vector`, `pgcrypto` and `citext`, as in PostgreSQL 16.
- **BLK-8** (production PostgreSQL version) is answered by the owner's finding (18). BLK-14 (a test server of the production major version) is addressed by the PostgreSQL 18 run, for the local suites only.

## 4. Data privacy in non-production branches

**Facts to assume until verified otherwise:** each Neon branch was created from a parent, so it starts with a **copy of the parent's data and of its roles' passwords**. Separate endpoints do not mean separate data or separate credentials.

**Verification (operator, read-only, no customer record is read):**
1. **Lineage.** Neon Console → Branches: for each non-production branch, record its parent and creation time. Any branch whose ancestry includes `production` started with production data.
2. **Presence of copied data, by counts only.** On each non-production branch:

```sql
SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM workspaces) AS workspaces, (SELECT max(created_at) FROM users) AS newest_user;
```

   Non-zero counts or production-like timestamps mean copied data. Do **not** select rows.
3. **Credentials.** For each non-production branch, try its role and password against the **production** direct endpoint. Authentication must fail; if it succeeds, the credential is shared.

**Recommendations, each needing owner approval:**
- **(R1)** Make `vercel-dev` the parent of every Preview branch, and make it **schema-only or sanitized**:
  - Neon offers schema-only branches on some plans; use one only if available on the current plan.
  - Otherwise create it once from a sanitized dump: schema plus synthetic seed data.
- **(R2)** Give `vercel-dev` its own role passwords: reset them, or use a dedicated role. Preview branches then inherit non-production credentials.
- **(R3)** Existing Preview branches that contain production data or production credentials: list them. **Deleting or resetting them needs explicit authorization.** Nothing is deleted or reset by this work.
- **(R4)** No migration may run against a branch that contains production data unless the owner explicitly accepts that.

## 5. Proposed infrastructure changes (none applied; all need approval; no purchase)

| # | Change | Where | Why |
|---|---|---|---|
| O-1 | Approve MIG-D1 option B | Code (this branch) | Migrations only via the direct URL |
| O-2 | Confirm `DATABASE_URL_UNPOOLED` exists in the Production scope, and record its fingerprint (helper below) | Vercel (read) | Production identity for `production.fingerprints` |
| O-3 | Record Production's pooled fingerprint in `production.pooledFingerprints` | Config, reviewed | GD8 recognizes Production through either URL |
| O-4 | Choose P1 or P2 for Preview builds (section 2.4) | Vercel Preview scope | Preview deployments build again without migrating |
| O-5 | R1–R2: sanitized `vercel-dev` parent with its own passwords | Neon | Privacy and credential isolation for future Previews |
| O-6 | Inventory existing Preview branches (section 4); decide R3 | Neon (read), then owner | Copied production data and credentials |
| O-7 | For each Preview that should migrate: one static entry (2.3), then opt-in | Config + Vercel | Explicit authorization |

The fingerprint helper prints fingerprints for both variables and never a URL:

```bash
DATABASE_URL='…' DATABASE_URL_UNPOOLED='…' npx tsx scripts/migration-guard.ts --fingerprint
```

Its output columns are: variable name, fingerprint, direct or pooled, and role.

# Migration authorization (PR-0.11)

COP V7.5 §6.5 is the authority. The mechanism was approved by the owner **for implementation and isolated testing only**:
- it does **not** authorize production migrations or a production deployment;
- it does **not** waive the environment evidence.

## What runs

| Entry point | What happens |
|---|---|
| `npm run vercel-build` (Vercel) | `scripts/vercel-build.ts`:<ul><li>guard exits **0** → migration runner (must exit 0) → `next build`;</li><li>guard exits **78** → `next build` only, and only outside Production;</li><li>anything else (other exit codes, signals, spawn errors, runner or build failure) → **exit 1**.</li></ul> |
| `npm run db:migrate`, `tsx scripts/migrate.ts` | The runner evaluates the **same guard** first, before connecting. Only "run" proceeds. It connects to exactly the URL the guard validated (`migrationUrl()`: `DATABASE_URL_UNPOOLED` on Vercel). |
| Test harness (`tests/db-reset-guard.ts`) | Runs the runner with `MIGRATION_CONTEXT=local` (or `ci`) and `MIGRATE_ALLOW_NON_PRODUCTION=1`, against the approved loopback test databases only. |

The runner's own semantics are unchanged:
- one transaction per file;
- a checksum per file, and an edited applied file aborts the run;
- an advisory lock against concurrent runners.

`MIGRATE_OPTIONAL` is removed: a missing URL is decided by the guard (skip only for a non-production build, never for Production).

## The guard (`scripts/migration-guard.ts`)

1. **Common validation, first:**
   - the target configuration `config/migration-targets.json` must be present and valid (**GD2**);
   - `DATABASE_URL`, when given, must parse strictly: postgres scheme, one host, a database, a user, and no `host`, `hostaddr`, `port`, `dbname`, `user` or `service` parameters (**GD2**).
2. **Context:**
   - On Vercel, `VERCEL_ENV` must be `production`, `preview` or `development` (**GD3**).
   - Off Vercel, `MIGRATION_CONTEXT` must be `local` or `ci`. There is **no Production context outside Vercel**: no manual or CLI fallback.
3. **Rows**, in order:

| Context | Rows |
|---|---|
| Local or CI | **GD1:** runs only with a URL, opt-in, and a target listed for that context and role |
| Production | <ul><li>**GD4:** a URL is required.</li><li>**GD5:** `VERCEL_GIT_COMMIT_REF=main`, plus commit SHA and Git provider, so CLI-style deployments fail.</li><li>**GD6:** the target must be a verified Production identity.</li><li>**GD7:** run.</li></ul> |
| Preview and Development | <ul><li>**GD8:** fail if the target is Production, or is not an approved isolated target and role.</li><li>**GD9:** no URL → skip (build), fail (direct).</li><li>**GD10:** isolated with opt-in → run.</li><li>**GD11:** isolated without opt-in → skip (build), fail (direct).</li></ul> |

**Target identity:**
- It is the SHA-256 of `<lower-case host>:<port>/<database>`. This is a **hint**, not proof of isolation.
- Verified identities are committed in `config/migration-targets.json` and reviewed like code.
- To compute one without printing the URL:

```bash
DATABASE_URL='…' npx tsx scripts/migration-guard.ts --fingerprint
```

## The runner needs the verified direct endpoint (checkpoint item 3)

The runner serializes with a **session** advisory lock and runs every file on one session. Through a transaction pooler (Neon's `-pooler` endpoint, PgBouncer) that is unsafe.

**Measured locally** through PgBouncer 1.22, transaction mode:

| Situation | Result |
|---|---|
| Pooler wrongly declared as a direct target, quiet pooler | The runner ran: the in-run session check saw no change, because one client kept the same server session. **Not detected.** |
| Same, with concurrent pooler traffic | The runner stopped itself before applying anything: "the migration session is not stable" |
| The aborted run above | **Leaked the runner lock on a pooled server session**: its unlock went to another session. Every later run, even direct, then waited indefinitely. |

**Controls now in the code:**
1. **The guard refuses pooled targets (primary control).** It refuses:
   - any `-pooler` host;
   - Production's `pooledFingerprints`, which are recognized as Production for GD8 but never runnable;
   - isolated targets declared `"endpoint": "pooled"`.
   Every isolated target must declare its endpoint.
2. **Session stability check (backstop only).** Before the first and before each file, the runner checks that its backend pid is unchanged and that its own session still holds the lock. It is not proof, as the quiet case shows.
3. **Bounded lock wait.** `MIGRATE_LOCK_WAIT_MS`, default 120 s; after it the runner fails with "the migration lock was not acquired …; nothing was applied" instead of hanging (tested).

**Consequence for Vercel.**
- On a Neon integration, the build's `DATABASE_URL` is normally the **pooled** URL, so a Production build fails closed (GD6) until migrations get the direct URL.
- How they get it is an owner decision (**MIG-D1**):
  - (a) the build's `DATABASE_URL` is the direct URL;
  - (b) the orchestrator passes a separately named direct URL to the runner only;
  - (c) an approved serialization that works through a pooler: for example, each file in one transaction holding `pg_advisory_xact_lock` and re-reading `schema_migrations` under it.
- **Option B is implemented on this branch for approval**: on Vercel, migrations use only `DATABASE_URL_UNPOOLED`, and the guard validates that exact connection. Design and operator steps: `docs/personalization/PREVIEW_DATABASE_AUTHORIZATION.md`.

## Before merging (required; not done from this workspace)

1. **Production fails closed by design until its identity is recorded.**
   - `production.fingerprints` is empty, so every Production build fails at GD6.
   - Record the verified direct **and** pooled fingerprints (DP13) **before** this merges, or Production deployments will stop. That is the intended fail-closed behaviour (P-4), but it must be planned.
2. **Preview builds.**
   - A Preview with a `DATABASE_URL` that is not an approved isolated target fails (GD8). If Preview currently shares a database with Production, every Preview build fails until an isolated Preview database is configured (BLK-16).
   - A Preview without `DATABASE_URL` builds without migrating (GD9).
3. **Operator evidence** (step-by-step: `docs/personalization/OPERATOR_ISOLATION_CHECKLIST.md`):
   - **DP6:** Vercel environment variables per environment, credential isolation, Production Branch, CLI practice.
   - **DP7:** a promotion gate that verifies the migration record before promotion.
   - **DP13, DP15:** verified target identities, roles and privileges.
   - **A-29:** the trust of `VERCEL_GIT_COMMIT_REF`. Metadata can be spoofed by anyone who controls the build environment; the guard is one layer of option C, not a guarantee.

## Tests

| File | Covers |
|---|---|
| `tests/migration-guard.test.ts` | <ul><li>DP1: every row GD1–GD11 with varied inputs.</li><li>DP5: static entry-point review.</li><li>DP9, DP10, DP11.</li><li>DP14 at the policy level.</li><li>Parsing and the committed configuration.</li></ul> |
| `tests/migration-guard-integration.test.ts` | <ul><li>DP2: local runner, allowed and denied before connection.</li><li>DP3: a failing migration records nothing.</li><li>DP4/DP8: a Preview build against a non-isolated database fails with zero DDL.</li><li>DP12: orchestrator order and exit propagation, with real child processes, including through `npm run vercel-build`.</li><li>DP14: bypass attempts, end to end.</li></ul> |

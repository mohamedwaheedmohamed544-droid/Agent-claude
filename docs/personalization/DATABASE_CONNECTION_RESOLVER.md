# Database connection resolver: Neon-integration override fix (P2)

## Problem

The verification deployment of `06b0230` failed at GD8. During the deployment, the Neon–Vercel integration **replaced** this branch's `DATABASE_URL` / `DATABASE_URL_UNPOOLED`:

| | Approved target | Injected by the integration |
|---|---|---|
| Endpoint | the approved development endpoint (fingerprint `93d729f9…`) | a production-derived endpoint |
| Database | `nexus_development` | `neondb` |
| Role | `nexus_preview_runner` | `neondb_owner` |

The guard correctly refused the injected identity. The approved P2 fingerprint is unchanged, and the injected endpoint is **not** authorized.

## Fix: one shared resolver (`src/lib/db-env.ts`)

| Context | Runtime (pooled) | Migrations (direct) | `DATABASE_URL*` |
|---|---|---|---|
| **Vercel Preview, branch authorized by a Preview entry** (today: `personalization/cop-integration`) | `NEXUS_PREVIEW_DATABASE_URL` | `NEXUS_PREVIEW_DATABASE_URL_UNPOOLED` | **Never read**, whatever the integration writes into them |
| Vercel Preview, any other branch | `DATABASE_URL` (unchanged) | `DATABASE_URL_UNPOOLED` (unchanged) | as before; setting the dedicated variables there is refused as ambiguous |
| Production, Development, local, CI | unchanged | unchanged | unchanged; setting the dedicated variables there is refused as ambiguous |

**One strict parser** (`parseConnectionString`) is used for every runtime and migration connection; the guard's `parseTarget` delegates to it. It requires:
- protocol `postgres` or `postgresql`;
- a single host, normalized to lower case (the Neon `-pooler` marker is removed for endpoint comparison);
- a port from 1 to 65535 (default 5432);
- a non-empty database and a non-empty role;
- `sslmode` at most once.

It **rejects connection-redirection parameters**: `host`, `hostaddr`, `port`, `database`, `dbname`, `user`, `service`, `servicefile`, `passfile` and `target_session_attrs`, in any letter case. For the dedicated Preview pair, **TLS is required** (`sslmode=require`, `verify-ca` or `verify-full`). Standard mode keeps its previous TLS behaviour.

**Vercel metadata must be consistent**, or the connection is refused (the guard reports GD3):
- `VERCEL_ENV` only together with `VERCEL`;
- on Vercel, `VERCEL_ENV` is `production`, `preview` or `development`;
- on a Preview, `VERCEL_GIT_COMMIT_REF` is present.

The dedicated variables set anywhere other than the authorized Preview branch are refused: another branch, another environment, off Vercel, a branch name differing in case or whitespace, or metadata stripped. **The approved Preview can never silently run in standard mode on `DATABASE_URL`.**

**Fail-closed on the authorized branch**, with no fallback:

| Situation | Runtime pools | Migration guard |
|---|---|---|
| A dedicated variable missing | refuse to start | **GD8** (failure, not the GD9 skip) |
| The two dedicated URLs name a different database, role, port or endpoint | refuse | **GD2** |
| A dedicated URL is malformed or has a redirection parameter | refuse | **GD2** |
| A dedicated URL without TLS (`sslmode` missing, `disable`, `allow` or `prefer`) | refuse | **GD8** |
| Vercel metadata missing or inconsistent | refuse | **GD3** |
| The direct variable is a pooled host | refuse | **GD8** |
| The direct connection is not the authorized fingerprint and role for this branch (e.g. the injected endpoint, the copied owner role, a recreated endpoint) | refuse | **GD8** |
| Correct dedicated pair | the approved target | **GD11**: migrations skipped; `next build` continues |

`MIGRATE_ALLOW_NON_PRODUCTION` stays unset, so no migration runs.

## Consumer audit

| Consumer | Before | Now |
|---|---|---|
| Application pool (`src/lib/db.ts`). Every route, the cron job and background execution (task runner, workflows, schedules) use it. | `process.env.DATABASE_URL` | `runtimeDatabaseUrl()` (resolver) |
| Workforce lock pool (`src/lib/agents/workforce-lock.ts`) | `process.env.DATABASE_URL` | `runtimeDatabaseUrl()` (resolver) |
| Integration status card (`src/lib/integrations/catalog.ts`) | `DATABASE_URL` host and presence | resolver; names the variable actually in use |
| Migration guard and runner (`scripts/migration-guard.ts`, `scripts/migrate.ts`) | `migrationUrl()` over `DATABASE_URL*` | `migrationUrl()` → resolver. The guard validates exactly the selected direct connection and its consistency with the selected pooled one; the runner connects to exactly that. |
| Operator tools (`scripts/test-db/*`) | `DATABASE_URL*` from a pulled env file | the dedicated pair when present (`operatorPair()`) |
| `scripts/admin-panel.ts`, `scripts/reset-accounts.ts` | explicit `DATABASE_URL` | **unchanged**: operator-only, run by hand with an explicit URL, never on Vercel |
| Health lists (`platform/health.ts`, `system-health.tsx`) | report whether variable *names* are present | unchanged (presence only, no connection) |

A static test enforces that no `src/` module except the resolver reads `DATABASE_URL*` or the dedicated variables directly.

## Vercel configuration: done by ChatGPT

ChatGPT has **created and verified** both dedicated variables. They are:
- encrypted and managed independently of the Neon integration;
- scoped to Preview, Git branch `personalization/cop-integration` only;
- matching the approved development database: role `nexus_preview_runner`, database `nexus_development`, the approved endpoint; the pooled variable uses the `-pooler` host.

The integration-managed `DATABASE_URL*` can stay; this branch never reads them.

**One thing to confirm before the next deployment:** both values must carry `sslmode=require` (or `verify-ca` / `verify-full`), as Neon's standard connection strings do (`?sslmode=require&channel_binding=require`). A value without it is refused (GD8) under the TLS rule. The real-format simulation in the QA package passes with Neon's format and is refused without `sslmode`.

**Expected log** of the next authorized verification deployment:

```
[migration-guard] (NEXUS_PREVIEW_DATABASE_URL_UNPOOLED) GD11 → skip: isolated target without opt-in: build only (context: preview)
[vercel-build] built without migration (guard skip)
```

**Before that deployment**, the operator can check the pair read-only with the existing tools. They prefer the dedicated pair when it is present in the pulled file:
- `verify-migration-state.ts --expect empty …`
- `credential-isolation-check.ts`

## Tests

| File | What |
|---|---|
| `tests/db-env.test.ts` (85) | Simulated integration overrides, including production-derived identities in `DATABASE_URL*`; every fail-closed case; unchanged Production, local and CI behaviour; the guard on the dedicated pair; the static consumer audit |
| Updated guard suites | The authorized-branch cases now use the dedicated variables. The apply tool's simulation includes the integration override and a "dedicated variables missing" case (GD8). |

A real-host reproduction (in the QA package, not in this public repository) shows:

| Situation | Result |
|---|---|
| As deployed at `06b0230` | GD8, runtime refused |
| With the dedicated variables, override still present | GD11, runtime on the approved endpoint |
| Dedicated variables set to the override | GD8 |

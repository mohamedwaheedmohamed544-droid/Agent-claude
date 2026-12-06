# Operator checklist: Vercel and Neon database isolation

- **Purpose:** produce the evidence COP V7.5 §6.5 requires before any migration-bearing branch is pushed or any migration runs:
  - DP6: environment, credential and Production Branch evidence;
  - DP7: a promotion gate;
  - DP13: verified target identities;
  - DP15: credential, role and privilege isolation;
  - BLK-16 / P-3: Preview cannot migrate Production;
  - BLK-13 / P-4: Production identity.
- **Constraints:**
  - Existing infrastructure only. **No purchase, plan upgrade or paid add-on.** If a step needs one, stop and record "not available on the current plan".
  - **Read-only.** No step changes a Vercel or Neon setting. Changes found to be needed are listed at the end and need owner approval.
  - **No secret leaves the operator's machine.** Record names, scopes, endpoint ids and fingerprints, never URLs or passwords.
  - **Never run a migration and never write to the Production database** during this checklist.
- **Context:** Vercel builds Preview deployments of pushed branches, and the `pr-0.11` Preview **failed at GD8**. That is the guard working: Preview's `DATABASE_URL` is not an approved isolated target. This checklist establishes what that `DATABASE_URL` points at.

## Owner findings (independently verified) and what they change

- Neon project "Claude agent" has `production`, `vercel-dev` and one `preview/<git branch>` per pushed branch, each with its own endpoint.
- Vercel has branch-specific `DATABASE_URL` / `DATABASE_URL_UNPOOLED` (from the Neon integration) and general ones per environment.
- Neon runs **PostgreSQL 18**.
- **Still unverified:** the effective connection identities and credential isolation. Sections B3, C2 and the privacy checks in `PREVIEW_DATABASE_AUTHORIZATION.md` §4 establish them.
- With MIG-D1 option B, fingerprint **both** variables per scope. The helper prints both:

```bash
DATABASE_URL='…' DATABASE_URL_UNPOOLED='…' npx tsx scripts/migration-guard.ts --fingerprint
```

## A. Vercel environment inventory (DP6)

**A1. Production Branch.** Vercel → Project → Settings → Git → *Production Branch*.
- **Expected:** `main`.
- **Record:** the value.

**A2. Variable names and scopes, without values.** Run the following in a local checkout linked to the project, or use Settings → Environment Variables:

```bash
vercel env ls
```

For every database-related variable (`DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `POSTGRES_*`, `PG*`, `NEXUS_*`, `MIGRATE_*`), record:
- its name;
- the environments it applies to: Production, Preview, Development;
- any branch-specific Preview override;
- whether it is "Sensitive";
- whether it was created by the Neon integration.

**A3. Which database each scope points at.** Do this on the operator's machine only.
1. Pull each scope into a temporary file outside any repository:

```bash
vercel env pull /tmp/vercel.<scope>.env --environment=<production|preview|development>
```

2. For each database URL, compute the fingerprint (it prints a hash only):

```bash
DATABASE_URL='<value>' npx tsx scripts/migration-guard.ts --fingerprint
```

3. Delete the temporary files.

**Record** a table of scope × variable → host type (`-pooler` or direct), Neon endpoint id (the `ep-…` part of the host, not secret), database name, role name and fingerprint.

- **Pass:** Preview and Development point at a **different** endpoint than Production, or have no database variable.
- **Fail (expected today, given GD8):** Preview resolves to Production's endpoint id. Then BLK-16 is open. Record it and go to section F.

**A4. CLI practice.** List the recent Production deployments:

```bash
vercel ls --prod
```

- **Pass:** every Production deployment's source is a Git commit on `main`; none came from a CLI upload.
- **Record:** the last 10 deployment sources.
- The guard refuses CLI-style Production builds (GD5); this checks practice.

**A5. Promotion gate (DP7).** Vercel → Settings → Git / Deployments.
- Determine whether Production deployments are promoted automatically, and whether the current plan can disable automatic assignment of production domains.
- **Record** what is available. If the gate cannot be configured on the current plan, the release rule is procedural: **no migration-bearing merge to `main` until the owner approves a controlled release** (§6.5 P-5).

## B. Neon project inventory (DP13)

**B1. Branches and endpoints.** Neon Console → Project → Branches. Record:
- every branch, which branch is the default (Production);
- each branch's compute endpoint id (`ep-…`);
- the parent-child relationships.

**B2. Direct versus pooled endpoint.** Neon Console → Connect, for the Production branch.
- The pooled host contains `-pooler`; the direct host does not.
- Compute **both** fingerprints (A3 step 2).
- **Record:** direct fingerprint → `production.fingerprints`; pooled fingerprint → `production.pooledFingerprints`.
- The migration runner runs **only** against the direct endpoint (section D).

**B3. Identity beyond the fingerprint.** A fingerprint is a hint, not proof. Over a **read-only** session to each endpoint (Neon SQL Editor, or `psql` with the URL), run:

```sql
SELECT current_database(), current_user, version();
SHOW neon.timeline_id;   -- if this setting is not available, record "not available"
SELECT count(*), max(name) FROM schema_migrations;
```

- **Record:** the timeline id per branch. It identifies the branch even when host aliases differ.
- **Pass:** Preview's timeline id differs from Production's.

## C. Credentials and privileges (DP15)

**C1. Roles per branch.** Neon Console → Branch → Roles. Record the role names on each branch.

> **Important:** a Neon branch copies its parent's roles **and passwords** when it is created. A Preview branch created from Production therefore shares Production's credential until that password is reset.

**C2. Cross-connection test.** For each non-production credential, attempt to connect to the **Production** endpoint with it:

```bash
psql "<preview URL with the host replaced by Production's direct host>" -c "SELECT 1"
```

- **Pass:** authentication fails.
- **Fail:** BLK-16 stays open (section F).

**C3. Privileges.** On each branch, with the role the application uses, run:

```sql
SELECT rolname, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user;
SELECT has_database_privilege(current_user, current_database(), 'CREATE');
```

**Record:** whether the application role can run DDL. On Neon the owner role usually can; note that as an accepted residual if no separate migration role exists.

## D. Migration runner endpoint (owner item 3)

**D1.** The runner (`scripts/migrate.ts`) holds a **session** advisory lock across all files. Through a transaction pooler that lock does not serialize concurrent runners. The guard therefore refuses:
- pooled identities;
- any `-pooler` host;
- isolated targets declared `"endpoint": "pooled"`.

**D2.** Vercel's build gets the URL from `DATABASE_URL`, which on Neon integrations is usually the **pooled** URL. With today's code a Production build with a pooled `DATABASE_URL` fails closed at GD6 ("migrations require the verified direct endpoint"). **This is intended.**

**D3.** Making Production migrations possible needs one of the following, as an owner decision (MIG-D1 in `DECISION_REGISTER.md`):
- (a) the build's `DATABASE_URL` is the direct URL;
- (b) the orchestrator passes a separate, explicitly named direct URL to the runner only;
- (c) an approved alternative serialization that works through a pooler.

None is implemented without approval.

## E. Record the evidence

- **E1.** Write a sanitized evidence note: the tables from A2, A3, A4, B1–B3, C1–C3. Names, scopes, endpoint ids, timeline ids, role names and fingerprints only.
- **E2.** If everything passes:
  1. Propose a change to `config/migration-targets.json` adding the Production direct and pooled fingerprints and any isolated Preview target (`"endpoint": "direct"`, its contexts and roles).
  2. The owner reviews it like code.
  3. Until it lands, **Production builds on the guarded code fail closed (GD6)**, so it must land before PR-0.11 is merged.

## F. If isolation fails (expected for Preview today)

These are **not** done by this checklist; each needs owner approval, on the current plan:

1. **Remove database variables from the Preview scope.** Previews then build without migrating (GD9) and run without a database. Preview functionality is limited, Production is safe.
2. **Point Preview at a separate, existing Neon branch:**
   - reset that branch's role password, or create a dedicated role, so its credential differs from Production's (C1);
   - set Preview's `DATABASE_URL` to that branch's **direct** URL;
   - add its fingerprint to `config/migration-targets.json` with contexts `["preview"]`.
   - **Only if the current Neon plan allows another branch:** no purchase.
3. **Leave as is.** Every Preview build fails at GD8, which is safe but noisy.

Until BLK-16 passes, no migration-bearing branch (PR-1.2 with 045, PR-1.3 with 046, PR-1.5 with 047) is pushed.

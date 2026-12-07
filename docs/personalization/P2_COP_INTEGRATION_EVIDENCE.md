# P2 evidence record: `personalization/cop-integration` → `nexus-development`

- **Status: APPLIED locally** with owner approval **`NEXUS-P2-CP-20261205-01`**. The approval covers control-plane credential evidence exclusively for: Neon project `nexus-development`, database `nexus_development`, role `nexus_preview_runner`, Git branch `personalization/cop-integration` (this branch was later renamed `preview`; see the 2026-12-07 note below — the approved target and substance are unchanged).
- **Recorded in the entry** (`authorization`): `credentialIsolation: "control-plane (owner-approved; NOT an executed authentication test)"`, the approval reference, the evidence file's sha256 and the time.
- **2026-12-07 correction (stale-documentation pass):** `config/migration-targets.json`'s live entry for this
  fingerprint now records approval reference `NEXUS-PREVIEW-BRANCH-20261207-02`, not `NEXUS-P2-CP-20261205-01`
  — this is the entry's current form after the branch rename and the role-separation correction
  (`migrationRoles`/`runtimeRoles` replacing the single `roles` field), not a new or independent approval. The
  evidence and approval recorded in this document remain the substantive basis for the decision; this note
  exists only so the approval reference actually in the config file is traceable back to this record instead
  of appearing unexplained.
- **No authentication-rejection test was executed**, and nothing here represents one.
- The apply tool refused to write until it received the approval **and** an approved scope (role, database, git ref) equal to the evidence.
- **Not pushed, not deployed, no migration**; `MIGRATE_ALLOW_NON_PRODUCTION` stays unset.
- **Disclosure:** host names, project and branch ids are withheld from this public repository (they are in the QA package). Only the fingerprint, which is a one-way hash, and the role and database names, which the entry needs, appear here.

## 1. Source

- **File:** `NEXUS_P2_VERIFIED_INFRASTRUCTURE_EVIDENCE.json`, sha256 `58b3e864ab86c9521863b64ded40315f8f3762d403b71f2ab99f99ed84a24fde`.
- **Producer:** independent live Neon and Vercel inspection (not the Claude operator script).
- **Verdict as delivered:** **FAIL**, because exactly one check was not executed (section 4).

## 2. Fingerprint, recomputed independently

The input is the evidence's direct host, port `5432` and database `nexus_development`.

| Method | Result |
|---|---|
| `sha256sum` of `<host>:5432/nexus_development` | `93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe` |
| Node `crypto` SHA-256 | `93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe` |
| The guard's own `parseTarget()` on a URL with that host, database and role (placeholder password) | `93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe`, role `nexus_preview_runner`, direct (not pooled) |
| Evidence `identity.fingerprint` and `candidateEntry.fingerprint` | identical |

## 3. Candidate entry, reviewed

```json
{ "label": "preview/personalization/cop-integration",
  "fingerprint": "93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe",
  "endpoint": "direct",
  "contexts": ["preview"],
  "roles": ["nexus_preview_runner"],
  "gitRefs": ["personalization/cop-integration"] }
```

| Requirement (P2) | Finding |
|---|---|
| Exact Git branch | `personalization/cop-integration`, one entry, no wildcard. Matches `run.gitRef`. |
| Dedicated role | `nexus_preview_runner`, not `neondb_owner` |
| Direct endpoint | The direct host has no `-pooler`, and `endpoint` is `direct`. The pooled host differs only by `-pooler` (MIG-D1 B consistency check ok). |
| Preview only | `contexts` is exactly `["preview"]` |
| Not Production | Separate Neon project and root branch, database `nexus_development` (Production's is `neondb`), endpoint different from Production's. The fingerprint is not among the Production identities. |
| No customer data | Fresh root branch (`parentBranchId: null`), 0 application tables |
| Validates | The resulting configuration passes `validateConfig` (P2 requires both roles and gitRefs) |

## 4. The one open item: credential isolation

| Kind of evidence | Status |
|---|---|
| **Executed authentication-rejection test** (the development credential presented to Production's authentication: SQLSTATE 28P01/28000) | **NOT EXECUTED** |
| **Control-plane evidence**: Production's role inventory contains only `neondb_owner`; `nexus_preview_runner` is absent | Reported by the independent inspection |

These are different kinds of evidence, and the record keeps them apart:
- The control-plane fact means the role cannot exist on Production's endpoint today.
- An executed test would show that Production's authentication actually rejects the credential.

The tooling labels its output either `authentication-rejection-test` or `control-plane (owner-approved; NOT an executed authentication test)`.

Ways to close the item:
- **(a) Executed test** (read-only, one login attempt):

```bash
npx tsx scripts/test-db/credential-isolation-check.ts --env-file <pulled Preview env> --production-direct-host <Production direct host> --production-database neondb
```

- **(b) Owner-approved control-plane evidence:**

```bash
npx tsx scripts/test-db/apply-preview-target.ts --report <evidence file> --control-plane-approval "<approval reference>" --write
```

  The approval reference is printed and recorded in the commit.

## 5. Real GD11 simulation

The simulation used the evidence's actual host, role and database; no credential is needed.

```bash
npx tsx scripts/test-db/apply-preview-target.ts --report <evidence file> --simulate-only
```

| Case | Result |
|---|---|
| Authorized Preview build (`personalization/cop-integration`, `nexus_preview_runner`, this endpoint, no opt-in) | **GD11, exit 78**: migrations skipped; the build continues |
| Explicit migration on that Preview | GD11, exit 1 (refused) |
| Another branch reusing the variables | GD8, exit 1 |
| Recreated endpoint | GD8, exit 1 |
| Another role on the same endpoint | GD8, exit 1 |
| Runtime and migration URLs on different endpoints | GD2, exit 1 |

The same command **without** approval and without `--simulate-only` refuses, with:
- `verdict is FAIL`;
- `check failed or missing: Preview credential is rejected by production`.

## 6. Still not authorized

- Push, deployment, migration, database initialization.
- Production fingerprints: Production stays fail-closed (GD6).
- Global Preview isolation for other branches (each needs its own entry).
- `MIGRATE_ALLOW_NON_PRODUCTION` stays unset.
- The Vercel variables are integration-managed: recheck them before the verification deployment.

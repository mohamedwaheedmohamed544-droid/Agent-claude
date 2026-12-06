# COP V7.5 — consolidated decision request for PR-1.2 to PR-1.5

- **Generated** by `scripts/cop-decisions.ts` from the verbatim source copies in `docs/personalization/sources/` (Appendix A §6.5, §7, §11, §12). Do not edit by hand: `tests/cop-decision-package.test.ts` fails if this file differs from the generator output.
- **Approved, not asked again:** P1-D6, P1-D16, P1-D24, P1-D32, P1-D33, P1-D34, P1-D35, P1-D2, P1-D2a, P1-D10, P1-D17, P1-D21, P1-D22, P1-D26, P1-D28.
- **Resolved in the source:** not listed here.
- **COP V7.5 remains the authoritative foundation.** Each PR still needs its own scope approval, and the §12 environment gates (BLK items) apply regardless of these answers (§12: "A planning correction does not authorize implementation").

## 1. Approved for PR-1.1 (implemented)

Derived from the source: P1-D2, P1-D2a, P1-D10, P1-D17, P1-D21, P1-D22, P1-D26, P1-D28. All approved as originally defined.

## 2. Decisions to answer, by the first PR that needs them

A decision is listed once, under the first PR it gates; the last column names every PR it gates. Gates come from the §12 rows, the §12 note and the §11 status. Rows quote the original definition verbatim.

### PR-1.2

- **Scope (§7, verbatim):** `\| 1.2 \| Store: the insert and conditional-update primitives used by §4.3, prune to 100, `getLatestCop`, `listCopVersions`, the export entry, and the §6.3 readiness guard with the 045 manifest \| 045 \| 1.1 \|`
- **Readiness (§12, verbatim):** `\| **1.2** \| Yes \| Yes \| **No:** P1-D32 (pushing); P1-D3 \| **No:** BLK-16 (pushing); BLK-8, BLK-15 (merge); BLK-13 (deploy) \| Yes \| BLK-16, BLK-17, BLK-8, BLK-15, BLK-13 \| **BLOCKED** (the branch may not be pushed) \|`
- **Already approved and applying here:** P1-D32. **Also needed here (asked under an earlier PR):** none.

| ID | Original definition (verbatim §11 row) | Depends on | Implication | Gates |
|---|---|---|---|---|
| P1-D3 | `\| P1-D3 \| Keep the latest 100 versions \| Awaiting approval (PR-1.2) \| Approve \|` | — | Retention of the latest 100 profile versions. | PR-1.2 |
| P1-D25 | `\| P1-D25 \| Schema readiness (§6.3): the manifest; one query; a **per-process** cache (60 s when ready, 10 s when not ready, no caching while the database is unavailable); invalidation **only** on schema SQLSTATEs (`42P01`, `42703`, `42704`, `42P10`); a cron-forced recheck; 503 when not ready; no query while the flag is off \| Open: internal; approval recommended (PR-1.2) \| Approve \|` | PR-0.11 | Schema readiness guard; 503 until migrations are verified. | PR-1.2 |

### PR-1.3

- **Scope (§7, verbatim):** `\| 1.3 \| Fingerprint v1 (§4.2); collector; the §4.3 refresh transaction with the latest-row `FOR UPDATE` guard; `classifyError` and the retry loop (§4.4); the §4.4a fallback; `getCop` fast path (§4.5); SQ and request coverage (§4.6.2); inline queue statements S1/S2 (attempt-first, covering cleanup, §4.6.5); the §6.3 guard with the 045–046 manifest; the single refresh entry point and the S2 sequence fallback (§4.6.2, §4.6.11); the attempt protocol (§4.4b); NEWER outcome handling (§4.1b); the COP read rate limit (§4.8); `backfill-cop.ts`; flag gating (§13.4) \| 046 \| 1.2 \|`
- **Readiness (§12, verbatim):** `\| **1.3** \| Yes \| Partly \| **No:** P1-D5, D33, D35 \| **No:** BLK-8 \| Yes \| BLK-8 \| **BLOCKED** \|`
- **Already approved and applying here:** P1-D28, P1-D33, P1-D35. **Also needed here (asked under an earlier PR):** none.

| ID | Original definition (verbatim §11 row) | Depends on | Implication | Gates |
|---|---|---|---|---|
| P1-D5 | `\| P1-D5 \| `NEXUS_COP` off in production, on in tests \| Awaiting approval (PR-1.3) \| Approve \|` | — | A feature flag, not an authorization or dependency approval. | PR-1.3 |
| P1-D14 | `\| P1-D14 \| Limits: `STATEMENT_TIMEOUT` 5 s, `LOCK_TIMEOUT` 2 s (read path), at most 3 refresh transactions per call, and a COP read rate limit of 60 per minute per user per bucket (§4.8) \| Awaiting approval (PR-1.3) \| Approve \|` | — | Read-path limits (statement and lock timeouts, refresh transactions per call, read rate limit). | PR-1.3, PR-1.3b |
| P1-D18 | `\| P1-D18 \| **Revised:** the fallback runs only for `55P03` in the lock phase on the read path; every `57014` is a FAILURE; rollback first; no queue write after a successful fallback \| Awaiting approval (PR-1.3) \| Approve \|` | P1-D14 | When the read-only fallback runs (lock timeout only) and how statement timeouts are classified. | PR-1.3, PR-1.3b |
| P1-D19 | `\| P1-D19 \| The queue lifecycle (§4.6): a `processing` state with a 2-minute lease and a fencing token; `attempts` counts completed failures; `failing` after a completed 5th failure or after 5 consecutive observed expirations; attempt-first inline paths; one claim per statement within the cron budget (60 s in V7; since V7.4 the route-aware `RECONCILE_BUDGET` of §4.4c). **V7 adds** S3b/T6b and the CHECK `pending ⇒ abandoned_claims = 0`. \| Awaiting approval (1.3 / 1.3b) \| Approve \|` | P1-D33, P1-D35 (approved) | Queue lifecycle and lease semantics. | PR-1.3, PR-1.3b |
| P1-D23 | `\| P1-D23 \| **New:** request-sequence coverage (§4.6.2). The global `cop_refresh_seq` with `CACHE 1`, `newest_request_seq`, covering cleanup (S1 and S3), and superseded success (T6b). \| Awaiting approval (046, PR-1.3 / 1.3b) \| Approve \|` | PR-1.2 | Request-sequence coverage. | PR-1.3, PR-1.3b |
| P1-D27 | `\| P1-D27 \| **New:** a new request on a `failing` row **continues** the incident (T11). Only a covering success ends it. \| Awaiting approval (PR-1.3) \| Approve \|` | P1-D19 | Incident continuation on a failing row. | PR-1.3, PR-1.3b |
| P1-D29 | `\| P1-D29 \| **New:** Hooks are invoked only after the triggering transaction commits, and every refresh goes through `refreshCop` (A-18, §4.6.2) \| Awaiting approval (PR-1.3, 1.4a, 1.4b); internal \| Approve \|` | PR-1.3 | Hooks only after commit; every refresh through refreshCop. | PR-1.3, PR-1.4a, PR-1.4b |
| P1-D31 | `\| P1-D31 \| **New:** the attempt protocol (§4.4b): commit, then a separate recheck, then a new SQ and a new REPEATABLE READ transaction; a shared budget of 3; a recheck failure is recorded with no cleanup \| Open: internal; approval recommended (PR-1.3) \| Approve \|` | P1-D23 | Attempt protocol and retry budget. | PR-1.3, PR-1.3b |

### PR-1.3b

- **Scope (§7, verbatim):** `\| 1.3b \| `cop_reconcile` cron job: S0 claim with lease and abandon limit, fenced S3/S3b/S4 completion (T6b), a budgeted one-row-at-a-time loop (§4.6), and the drift sweep (§4.7). One line in `cron/tick`. \| — \| 1.3 \|`
- **Readiness (§12, verbatim):** `\| **1.3b** \| Yes \| Partly (EV17 shows sequential jobs) \| **No:** P1-D33, D35 \| **No:** BLK-9 (a ≥ 110 s window), BLK-8 \| Yes \| BLK-9, BLK-8 \| **BLOCKED** \|`
- **Already approved and applying here:** P1-D28, P1-D33, P1-D35. **Also needed here (asked under an earlier PR):** P1-D14, P1-D18, P1-D19, P1-D23, P1-D27, P1-D31.

No new decision first needed here.

### PR-1.4a

- **Scope (§7, verbatim):** `\| 1.4a \| Hooks (attempt-first, §4.5): onboarding saved or skipped, invitation accepted (both call sites), member role change or removal \| — \| 1.3 \|`
- **Readiness (§12, verbatim):** `\| **1.4a** \| Yes \| Shared files re-diffed at the pre-execution review \| n/a \| BLK-12 \| Yes \| upstream PRs \| **NEEDS CLARIFICATION** (after 1.3) \|`
- **Already approved and applying here:** none. **Also needed here (asked under an earlier PR):** P1-D29.

No new decision first needed here.

### PR-1.4b

- **Scope (§7, verbatim):** `\| 1.4b \| Hooks (attempt-first): organization attach and detach, integration connect and disconnect (OAuth and API key), department create and delete \| — \| 1.4a \|`
- **Readiness (§12, verbatim):** `\| **1.4b** \| Yes \| Same as 1.4a \| n/a \| BLK-12 \| Yes \| upstream PRs \| **NEEDS CLARIFICATION** (after 1.4a) \|`
- **Already approved and applying here:** none. **Also needed here (asked under an earlier PR):** P1-D29.

No new decision first needed here.

### PR-1.5

- **Scope (§7, verbatim):** `\| 1.5 \| Facts (§3.1–§3.4) with validation and the 047 CHECKs (§3.5); attribution (§3.3); fingerprint v2 / `cop-2` (§4.2); the manifest guard (§6.3); the `copRoute` wrapper with `resolveCopAccess` and the route-level authorization (§5.7); COP routes using `projectCop`; `refreshStatus` (§5.3); the §6.3 guard with the 045–047 manifest; the rate limit on COP routes (§4.8); response isolation (§5.6.4) \| 047 \| 1.3, 1.3b \|`
- **Readiness (§12, verbatim):** `\| **1.5** \| Yes \| Yes (EV18) \| **No:** P1-D6, D24, D16, D8, D9, D20, D34 \| **No:** BLK-16 (pushing; adds 047), BLK-8 (tests) \| Yes (AZ39–AZ51 and others) \| BLK-3, BLK-16, BLK-8 \| **NEEDS CLARIFICATION**, and **BLOCKED** from being pushed \|`
- **Already approved and applying here:** P1-D6, P1-D16, P1-D24, P1-D34. **Also needed here (asked under an earlier PR):** none.

| ID | Original definition (verbatim §11 row) | Depends on | Implication | Gates |
|---|---|---|---|---|
| P1-D8 | `\| P1-D8 \| Confirmable keys (6) \| Awaiting approval (PR-1.5) \| Approve \|` | D-I1 (approved) | The six confirmable keys; the industry Fact domain must match the ONB-2 taxonomy (19 industries + other). | PR-1.5 |
| P1-D9 | `\| P1-D9 \| Facts by removed, demoted or deleted users stay valid \| Awaiting approval (PR-1.5) \| Approve \|` | P1-D8 | Facts stay valid after their author is removed, demoted or deleted; attribution shows the status. | PR-1.5 |
| P1-D15 | `\| P1-D15 \| Undo PR-1.5 by roll-forward only, R=(1,3,3) \| Awaiting approval (PR-1.5) \| Approve \|` | PR-1.5 | How PR-1.5 is undone: roll forward with R=(1,3,3), never a down-migration. | PR-1.5 |
| P1-D20 | `\| P1-D20 \| **New:** the Facts validation schemas (§3.5), with database CHECKs for type, size and state/value consistency. Value domains are enforced in code and at build time. \| Awaiting approval (PR-1.5) \| Approve \|` | P1-D8 | Facts validation schemas and database CHECKs. | PR-1.5 |
| P1-D30 | `\| P1-D30 \| **New:** COP response headers (§5.6.4): `Cache-Control: private, no-store`, `Vary: Cookie, Authorization, x-nexus-workspace`; conditional requests **ignored** (successful GET remains 200; errors retain status; never 304); ETag computed over the projection \| Open: internal; approval recommended (PR-1.5) \| Approve \|` | P1-D34 (approved) | Response headers; no shared caching. | PR-1.5 |

### Not gating any COP PR in the source

| ID | Original definition (verbatim §11 row) | Depends on | Implication | Gates |
|---|---|---|---|---|
| P1-D4 | `\| P1-D4 \| Solo sign-up option \| **Deferred** \| Future UI and product decision \|` | — | Deferred in the source; individuals are supported as an onboarding workspace type, not as a COP Fact. | — |
| P1-D12 | `\| P1-D12 \| Optional PR-0.10 for F-1 \| Open \| Your call \|` | — | Optional PR-0.10 narrowing class C exposure in existing routes (finding F-1); independent of COP. | — |

§12 also lists BLK-11 (P1-D16, D2, D2a, D10, D8, D9, D5). D8 and D9 (PR-1.5) and D5 (PR-1.3) remain; answering them closes BLK-11.

## 3. Release gates that no decision can lift

- **Migration-bearing branches (1.2 adds 045, 1.3 adds 046, 1.5 adds 047)** may not be pushed before BLK-16 and the §6.5 evidence (DP6, DP7, DP13, DP15) are verified (§12, P-3). See `docs/personalization/OPERATOR_ISOLATION_CHECKLIST.md`.
- **The migration runner needs the verified direct endpoint** (its session advisory lock does not serialize through a transaction pooler). Alternative: MIG-D1 in `DECISION_REGISTER.md`.
- BLK-8 (PostgreSQL version), BLK-9 (cron window), BLK-12, BLK-13, BLK-15 per the §12 rows above.

## 4. PR-0.11 mechanism

Approved for implementation and isolated testing only (no production migration or deployment; the environment evidence DP6, DP7, DP13, DP15 is still required). Source text, verbatim:

> **6. Runner interaction.** Candidate: small TypeScript build orchestrator, not a shell-dependent `&&` chain. Guard 0 → run migration, require actual exit 0 → run build; 78 → skip runner and build only in permitted non-production contexts; other exit codes, signals/spawn errors, runner/build failures → fail. Guard checks also run inside `scripts/migrate.ts` before any connection, including direct invocation and `npm run db:migrate`. This is a minimal proposed expansion of PR-0.11's earlier scope; approve explicitly before implementation. Do not change per-file transactional/checksum semantics. DP12 tests real npm-compatible invocation using stub children and verifies signals/failure propagation. DP14 verifies direct runner rejection and zero connection/DDL; DP15 verifies configuration evidence. README must match approved policy. If trustworthy metadata or separate credentials cannot be established on current hosting, do not enable guarded migrations or push migration-bearing branches; agree a safe alternative first. No infrastructure purchase is authorized.

## 5. How to answer

For each ID, answer **approve** (as the source recommends), **amend** (state the change) or **defer**. Answering a whole PR group at once is enough to start that PR's scope approval.

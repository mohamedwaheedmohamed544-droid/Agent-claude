# COP V7.5 — consolidated decision package

- **Generated** by `scripts/cop-decisions.ts` from the verbatim source copies in `docs/personalization/sources/` (Appendix A §11, §12, §6.5). Do not edit by hand: `tests/cop-decision-package.test.ts` fails if this file differs from the generator output.
- **Owner-approved, not asked again:** P1-D6, P1-D16, P1-D24, P1-D32, P1-D33, P1-D34, P1-D35 (handover V2 §7.1 overlay).
- **Resolved in the source:** not listed here.
- **COP V7.5 remains the authoritative foundation.**

## 1. Decisions required for PR-1.1

Derived from the source: an unresolved decision whose status names PR-1.1 (or "rule in 1.1"), or that §12 lists as unresolved for PR-1.1.

| ID | Original definition (verbatim §11 row) | Depends on | Implication |
|---|---|---|---|
| P1-D2 | `\| P1-D2 \| Context comes only from Facts; otherwise `unspecified` \| Awaiting approval \| Approve \|` | — | Without it there is no rule for when context counts as confirmed; every later package depends on it. |
| P1-D2a | `\| P1-D2a \| The `unverified` origin and the default-equal rule \| Awaiting approval \| Approve \|` | P1-D2 | Defines unverified values and the default-equal rule; needed for provenance in the registry. |
| P1-D10 | `\| P1-D10 \| The class matrix (§5.3, a rendering of `CLASS_POLICY`) and the projections (§5.4) \| Awaiting approval (PR-1.1) \| Approve \|` | P1-D24 (approved: C), P1-D16 (approved) | The class matrix and projections are what CLASS_POLICY renders: the field-level security boundary. |
| P1-D17 | `\| P1-D17 \| **Revised:** the four-way tuple classification (EQUAL, NEWER, OLDER, INCOMPATIBLE), the release contract, the stored `fingerprint_version`, and the latest-row `FOR UPDATE` guard \| Awaiting approval (rule in 1.1, column in 1.2, guard in 1.3) \| Approve \|` | — | Its rule lands in PR-1.1 (its column in 045 / PR-1.2, its guard in PR-1.3), so PR-1.1 needs it. |
| P1-D21 | `\| P1-D21 \| **New:** INCOMPATIBLE handling. No profile write (§4.1c), never FRESH, never serve the stored profile. Serve an in-memory build or 503. Admin `degraded`. Diagnostics in logs and counts only. The sweep excludes it; covered queue completion follows §4.1a. \| Awaiting approval (PR-1.1 rule; PR-1.3 and 1.3b behaviour) \| Approve \|` | P1-D28 | How incompatible stored profiles are handled; prevents writing or serving them. |
| P1-D22 | `\| P1-D22 \| The registry boundary (§5.6): schema, registry, `PUBLIC_PATH_MAP` and `INTERNAL_ONLY`; the path grammar; unknown input causes a whole-response 500; serialized re-check \| Awaiting approval (PR-1.1) \| Approve \|` | P1-D10 | The registry boundary: unknown fields fail the whole response. |
| P1-D26 | `\| P1-D26 \| **New:** the meaning of `confidence` and confirmation by origin only (§2). No change to the data model. \| Awaiting approval (PR-1.1) \| Approve \|` | P1-D2a | Meaning of `confidence`; no data-model change. |
| P1-D28 | `\| P1-D28 \| NEWER reading (§4.1b): **P_read**, **P_inputs** (strict in fallback builds) and **P_build**. 503 whenever a fallback build is not possible (LIM-8). "No profile writes" scope in §4.1c. \| Open: internal; approval recommended (PR-1.1, PR-1.3) \| Approve \|` | P1-D21 | How newer profiles are read; 503 when a fallback build is impossible. |

§12 also lists blockers BLK-3 and BLK-11 for PR-1.1. BLK-3 (P1-D24, P1-D6) is approved. BLK-11 groups P1-D16, D2, D2a, D10, D8, D9 and D5: D16 is approved and D2, D2a, D10 are above; D8 and D9 (PR-1.5) and D5 (PR-1.3) do not gate PR-1.1 code by their own status and are in §2. They can be answered now so BLK-11 closes in one step.

## 2. Other unresolved decisions

Grouped by the first PR or migration the source names.

| ID | Original definition (verbatim §11 row) | Depends on | Implication |
|---|---|---|---|
| P1-D23 | `\| P1-D23 \| **New:** request-sequence coverage (§4.6.2). The global `cop_refresh_seq` with `CACHE 1`, `newest_request_seq`, covering cleanup (S1 and S3), and superseded success (T6b). \| Awaiting approval (046, PR-1.3 / 1.3b) \| Approve \|` | PR-1.2 | Request-sequence coverage. |
| P1-D19 | `\| P1-D19 \| The queue lifecycle (§4.6): a `processing` state with a 2-minute lease and a fencing token; `attempts` counts completed failures; `failing` after a completed 5th failure or after 5 consecutive observed expirations; attempt-first inline paths; one claim per statement within the cron budget (60 s in V7; since V7.4 the route-aware `RECONCILE_BUDGET` of §4.4c). **V7 adds** S3b/T6b and the CHECK `pending ⇒ abandoned_claims = 0`. \| Awaiting approval (1.3 / 1.3b) \| Approve \|` | P1-D33, P1-D35 (approved) | Queue lifecycle and lease semantics. |
| P1-D3 | `\| P1-D3 \| Keep the latest 100 versions \| Awaiting approval (PR-1.2) \| Approve \|` | — | Retention of the latest 100 profile versions. |
| P1-D25 | `\| P1-D25 \| Schema readiness (§6.3): the manifest; one query; a **per-process** cache (60 s when ready, 10 s when not ready, no caching while the database is unavailable); invalidation **only** on schema SQLSTATEs (`42P01`, `42703`, `42704`, `42P10`); a cron-forced recheck; 503 when not ready; no query while the flag is off \| Open: internal; approval recommended (PR-1.2) \| Approve \|` | PR-0.11 | Schema readiness guard; 503 until migrations are verified. |
| P1-D5 | `\| P1-D5 \| `NEXUS_COP` off in production, on in tests \| Awaiting approval (PR-1.3) \| Approve \|` | — | A feature flag, not an authorization or dependency approval. |
| P1-D14 | `\| P1-D14 \| Limits: `STATEMENT_TIMEOUT` 5 s, `LOCK_TIMEOUT` 2 s (read path), at most 3 refresh transactions per call, and a COP read rate limit of 60 per minute per user per bucket (§4.8) \| Awaiting approval (PR-1.3) \| Approve \|` | — | See the original definition. |
| P1-D18 | `\| P1-D18 \| **Revised:** the fallback runs only for `55P03` in the lock phase on the read path; every `57014` is a FAILURE; rollback first; no queue write after a successful fallback \| Awaiting approval (PR-1.3) \| Approve \|` | — | See the original definition. |
| P1-D27 | `\| P1-D27 \| **New:** a new request on a `failing` row **continues** the incident (T11). Only a covering success ends it. \| Awaiting approval (PR-1.3) \| Approve \|` | P1-D19 | Incident continuation on a failing row. |
| P1-D29 | `\| P1-D29 \| **New:** Hooks are invoked only after the triggering transaction commits, and every refresh goes through `refreshCop` (A-18, §4.6.2) \| Awaiting approval (PR-1.3, 1.4a, 1.4b); internal \| Approve \|` | PR-1.3 | Hooks only after commit; every refresh through refreshCop. |
| P1-D31 | `\| P1-D31 \| **New:** the attempt protocol (§4.4b): commit, then a separate recheck, then a new SQ and a new REPEATABLE READ transaction; a shared budget of 3; a recheck failure is recorded with no cleanup \| Open: internal; approval recommended (PR-1.3) \| Approve \|` | P1-D23 | Attempt protocol and retry budget. |
| P1-D8 | `\| P1-D8 \| Confirmable keys (6) \| Awaiting approval (PR-1.5) \| Approve \|` | D-I1 (approved) | The six confirmable keys; the industry Fact domain must match the ONB-2 taxonomy (19 industries + other). |
| P1-D9 | `\| P1-D9 \| Facts by removed, demoted or deleted users stay valid \| Awaiting approval (PR-1.5) \| Approve \|` | — | See the original definition. |
| P1-D15 | `\| P1-D15 \| Undo PR-1.5 by roll-forward only, R=(1,3,3) \| Awaiting approval (PR-1.5) \| Approve \|` | — | See the original definition. |
| P1-D20 | `\| P1-D20 \| **New:** the Facts validation schemas (§3.5), with database CHECKs for type, size and state/value consistency. Value domains are enforced in code and at build time. \| Awaiting approval (PR-1.5) \| Approve \|` | P1-D8 | Facts validation schemas and database CHECKs. |
| P1-D30 | `\| P1-D30 \| **New:** COP response headers (§5.6.4): `Cache-Control: private, no-store`, `Vary: Cookie, Authorization, x-nexus-workspace`; conditional requests **ignored** (successful GET remains 200; errors retain status; never 304); ETag computed over the projection \| Open: internal; approval recommended (PR-1.5) \| Approve \|` | P1-D34 (approved) | Response headers; no shared caching. |
| P1-D4 | `\| P1-D4 \| Solo sign-up option \| **Deferred** \| Future UI and product decision \|` | — | Deferred in the source; individuals are supported as an onboarding workspace type, not as a COP Fact. |
| P1-D12 | `\| P1-D12 \| Optional PR-0.10 for F-1 \| Open \| Your call \|` | — | See the original definition. |

## 3. PR-0.11 mechanism approval

D32 option C is approved; the mechanism is not. Source text, verbatim:

> This is the single authority for migration authorization. Nothing here is environment-verified. D32 remains open; recommend C, with a narrowly scoped runner check, rather than relying on a build-only wrapper. The exact implementation requires separate PR-0.11 approval.

> **6. Runner interaction.** Candidate: small TypeScript build orchestrator, not a shell-dependent `&&` chain. Guard 0 → run migration, require actual exit 0 → run build; 78 → skip runner and build only in permitted non-production contexts; other exit codes, signals/spawn errors, runner/build failures → fail. Guard checks also run inside `scripts/migrate.ts` before any connection, including direct invocation and `npm run db:migrate`. This is a minimal proposed expansion of PR-0.11's earlier scope; approve explicitly before implementation. Do not change per-file transactional/checksum semantics. DP12 tests real npm-compatible invocation using stub children and verifies signals/failure propagation. DP14 verifies direct runner rejection and zero connection/DDL; DP15 verifies configuration evidence. README must match approved policy. If trustworthy metadata or separate credentials cannot be established on current hosting, do not enable guarded migrations or push migration-bearing branches; agree a safe alternative first. No infrastructure purchase is authorized.

Requested: approve the mechanism exactly as quoted. The execution plan is in `PR-0_11_EXECUTION.md`.

## 4. How to answer

For each ID, answer **approve** (as the source recommends), **amend** (state the change) or **defer**.

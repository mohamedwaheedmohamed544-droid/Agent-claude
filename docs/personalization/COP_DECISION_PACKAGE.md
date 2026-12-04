# COP V7.5 — consolidated decision package (QA-10)

- **Scope:** every COP decision that is still unresolved, plus the PR-0.11 mechanism approval.
- **Source:** each row in the "Original definition" column is copied **verbatim** from Appendix A §11 of the handover (V2).
- **Recommendations:** the column is the source's own wording.
- **Additions here:** "Blocks", "Depends on" and "Implication".
- **Not asked again:** decisions the owner has already approved (handover §7.1 overlay: D6 Deny, D16, D24 C, D32 C, D33 conditional, D34, D35) appear only in §3, for reference.
- **COP V7.5 remains the authoritative foundation.** No competing runtime context architecture is built before these decisions (see `CTX1_CONTEXT_CONTRACTS.md`).

## 1. Decisions needed for the first COP package (PR-1.1)

| ID | Original definition (verbatim §11 row) | Blocks | Depends on | Implication |
|---|---|---|---|---|
| P1-D2 | ` P1-D2 \| Context comes only from Facts; otherwise `unspecified` \| Awaiting approval \| Approve ` | PR-1.1 | — | Without it there is no rule for when context counts as confirmed; every later package depends on it. Approving keeps context `unspecified` unless confirmed through Facts: no guessing from sign-up answers. |
| P1-D2a | ` P1-D2a \| The `unverified` origin and the default-equal rule \| Awaiting approval \| Approve ` | PR-1.1 | D2 | Defines what an unconfirmed value is and how default-equal values are treated; needed for provenance in the registry. |
| P1-D10 | ` P1-D10 \| The class matrix (§5.3, a rendering of `CLASS_POLICY`) and the projections (§5.4) \| Awaiting approval (PR-1.1) \| Approve ` | PR-1.1 | D24 (approved: C), D16 (approved) | The class matrix and projections are what CLASS_POLICY renders; without it the field-level security boundary cannot be built. |
| P1-D21 | ` P1-D21 \| **New:** INCOMPATIBLE handling. No profile write (§4.1c), never FRESH, never serve the stored profile. Serve an in-memory build or 503. Admin `degraded`. Diagnostics in logs and counts only. The sweep excludes it; covered queue completion follows §4.1a. \| Awaiting approval (PR-1.1 rule; PR-1.3 and 1.3b behaviour) \| Approve ` | PR-1.1 (rule), PR-1.3/1.3b (behaviour) | D28 | How incompatible stored profiles are handled; prevents writing or serving them. |
| P1-D22 | ` P1-D22 \| The registry boundary (§5.6): schema, registry, `PUBLIC_PATH_MAP` and `INTERNAL_ONLY`; the path grammar; unknown input causes a whole-response 500; serialized re-check \| Awaiting approval (PR-1.1) \| Approve ` | PR-1.1 | D10 | The registry boundary: unknown fields fail the whole response. This is the core protection against leaking fields. |
| P1-D26 | ` P1-D26 \| **New:** the meaning of `confidence` and confirmation by origin only (§2). No change to the data model. \| Awaiting approval (PR-1.1) \| Approve ` | PR-1.1 | D2a | Meaning of `confidence`; no data-model change. |
| P1-D28 | ` P1-D28 \| NEWER reading (§4.1b): **P_read**, **P_inputs** (strict in fallback builds) and **P_build**. 503 whenever a fallback build is not possible (LIM-8). "No profile writes" scope in §4.1c. \| Open: internal; approval recommended (PR-1.1, PR-1.3) \| Approve ` | PR-1.1, PR-1.3 | D21 | How newer profiles are read; 503 when a fallback build is impossible. |

## 2. Decisions needed later (PR-1.2 to PR-1.5), in dependency order

| ID | Original definition (verbatim §11 row) | Blocks | Depends on | Implication |
|---|---|---|---|---|
| P1-D3 | ` P1-D3 \| Keep the latest 100 versions \| Awaiting approval (PR-1.2) \| Approve ` | PR-1.2 | PR-1.1 | Retention of 100 profile versions; bounds storage. |
| P1-D17 | ` P1-D17 \| **Revised:** the four-way tuple classification (EQUAL, NEWER, OLDER, INCOMPATIBLE), the release contract, the stored `fingerprint_version`, and the latest-row `FOR UPDATE` guard \| Awaiting approval (rule in 1.1, column in 1.2, guard in 1.3) \| Approve ` | PR-1.1, 1.2, 1.3 | — | Its rule lives in 1.1 and its column in migration 045; see the source row. |
| P1-D25 | ` P1-D25 \| Schema readiness (§6.3): the manifest; one query; a **per-process** cache (60 s when ready, 10 s when not ready, no caching while the database is unavailable); invalidation **only** on schema SQLSTATEs (`42P01`, `42703`, `42704`, `42P10`); a cron-forced recheck; 503 when not ready; no query while the flag is off \| Open: internal; approval recommended (PR-1.2) \| Approve ` | PR-1.2 | PR-0.11 | Schema readiness guard; 503 until migrations are verified. |
| P1-D5 | ` P1-D5 \| `NEXUS_COP` off in production, on in tests \| Awaiting approval (PR-1.3) \| Approve ` | PR-1.3 | — | `NEXUS_COP` off in production and on in tests. Note: this is a feature flag, not an authorization or dependency approval. |
| P1-D14 | ` P1-D14 \| Limits: `STATEMENT_TIMEOUT` 5 s, `LOCK_TIMEOUT` 2 s (read path), at most 3 refresh transactions per call, and a COP read rate limit of 60 per minute per user per bucket (§4.8) \| Awaiting approval (PR-1.3) \| Approve ` | PR-1.3 | — | See the source row. |
| P1-D18 | ` P1-D18 \| **Revised:** the fallback runs only for `55P03` in the lock phase on the read path; every `57014` is a FAILURE; rollback first; no queue write after a successful fallback \| Awaiting approval (PR-1.3) \| Approve ` | PR-1.3 | — | See the source row. |
| P1-D19 | ` P1-D19 \| The queue lifecycle (§4.6): a `processing` state with a 2-minute lease and a fencing token; `attempts` counts completed failures; `failing` after a completed 5th failure or after 5 consecutive observed expirations; attempt-first inline paths; one claim per statement within the cron budget (60 s in V7; since V7.4 the route-aware `RECONCILE_BUDGET` of §4.4c). **V7 adds** S3b/T6b and the CHECK `pending ⇒ abandoned_claims = 0`. \| Awaiting approval (1.3 / 1.3b) \| Approve ` | PR-1.3/1.3b | D33 (approved), D35 (approved) | Queue lifecycle and lease semantics. |
| P1-D23 | ` P1-D23 \| **New:** request-sequence coverage (§4.6.2). The global `cop_refresh_seq` with `CACHE 1`, `newest_request_seq`, covering cleanup (S1 and S3), and superseded success (T6b). \| Awaiting approval (046, PR-1.3 / 1.3b) \| Approve ` | 046, PR-1.3/1.3b | PR-1.2 | Request-sequence coverage: the global sequence and covering cleanup. |
| P1-D27 | ` P1-D27 \| **New:** a new request on a `failing` row **continues** the incident (T11). Only a covering success ends it. \| Awaiting approval (PR-1.3) \| Approve ` | PR-1.3 | D19 | A new request continues a failing incident. |
| P1-D29 | ` P1-D29 \| **New:** Hooks are invoked only after the triggering transaction commits, and every refresh goes through `refreshCop` (A-18, §4.6.2) \| Awaiting approval (PR-1.3, 1.4a, 1.4b); internal \| Approve ` | PR-1.3, 1.4a, 1.4b | PR-1.3 | Hooks run only after commit; every refresh goes through refreshCop. |
| P1-D31 | ` P1-D31 \| **New:** the attempt protocol (§4.4b): commit, then a separate recheck, then a new SQ and a new REPEATABLE READ transaction; a shared budget of 3; a recheck failure is recorded with no cleanup \| Open: internal; approval recommended (PR-1.3) \| Approve ` | PR-1.3 | D23 | Attempt protocol and retry budget. |
| P1-D8 | ` P1-D8 \| Confirmable keys (6) \| Awaiting approval (PR-1.5) \| Approve ` | PR-1.5 | D-I1 (approved) for the industry domain | The six confirmable keys. The industry Fact domain must match the ONB-2 taxonomy (now 19 industries plus "other"). |
| P1-D9 | ` P1-D9 \| Facts by removed, demoted or deleted users stay valid \| Awaiting approval (PR-1.5) \| Approve ` | PR-1.5 | — | Facts entered by removed users stay valid. |
| P1-D15 | ` P1-D15 \| Undo PR-1.5 by roll-forward only, R=(1,3,3) \| Awaiting approval (PR-1.5) \| Approve ` | PR-1.5 | — | See the source row. |
| P1-D20 | ` P1-D20 \| **New:** the Facts validation schemas (§3.5), with database CHECKs for type, size and state/value consistency. Value domains are enforced in code and at build time. \| Awaiting approval (PR-1.5) \| Approve ` | PR-1.5 | D8 | Facts validation schemas and database CHECKs. |
| P1-D30 | ` P1-D30 \| **New:** COP response headers (§5.6.4): `Cache-Control: private, no-store`, `Vary: Cookie, Authorization, x-nexus-workspace`; conditional requests **ignored** (successful GET remains 200; errors retain status; never 304); ETag computed over the projection \| Open: internal; approval recommended (PR-1.5) \| Approve ` | PR-1.5 | D34 (approved) | Response headers: no shared caching, conditional requests ignored. |
| P1-D12 | ` P1-D12 \| Optional PR-0.10 for F-1 \| Open \| Your call ` | — | — | Optional in the source. |
| P1-D4 | ` P1-D4 \| Solo sign-up option \| **Deferred** \| Future UI and product decision ` | — | — | Deferred in the source; individuals are already supported through ONB-2 workspace type, not as a COP Fact. |

## 3. Already approved by the owner (handover §7.1 overlay; not asked again)

P1-D6 (Deny inherited org-admin Facts writes), P1-D16, P1-D24 (option C), P1-D32 (option C), P1-D33 (conditional on measured validation), P1-D34, P1-D35.

## 4. PR-0.11 mechanism approval (migration guard)

D32 (option C) is approved; the **mechanism** is not. Source text, verbatim:

> This is the single authority for migration authorization. Nothing here is environment-verified. D32 remains open; recommend C, with a narrowly scoped runner check, rather than relying on a build-only wrapper. The exact implementation requires separate PR-0.11 approval.

> **6. Runner interaction.** Candidate: small TypeScript build orchestrator, not a shell-dependent `&&` chain. Guard 0 → run migration, require actual exit 0 → run build; 78 → skip runner and build only in permitted non-production contexts; other exit codes, signals/spawn errors, runner/build failures → fail. Guard checks also run inside `scripts/migrate.ts` before any connection, including direct invocation and `npm run db:migrate`. This is a minimal proposed expansion of PR-0.11's earlier scope; approve explicitly before implementation. Do not change per-file transactional/checksum semantics. DP12 tests real npm-compatible invocation using stub children and verifies signals/failure propagation. DP14 verifies direct runner rejection and zero connection/DDL; DP15 verifies configuration evidence. README must match approved policy. If trustworthy metadata or separate credentials cannot be established on current hosting, do not enable guarded migrations or push migration-bearing branches; agree a safe alternative first. No infrastructure purchase is authorized.

**Requested approval** (one decision):
- **Approve** the TypeScript build orchestrator plus the pre-connection guard inside `scripts/migrate.ts`, exactly as in point 6 above.
  - It also covers direct `npm run db:migrate`.
  - Per-file transactional and checksum behaviour is unchanged.
  - Tests DP12, DP14 and DP15.
- **Implication:** it changes the Vercel build entry point (`vercel-build`) and the migration runner.
- **Order:** it must merge before any migration-bearing COP branch (045–047) is published. Environment evidence DP6 (Vercel targets) and DP13 (production fingerprint) is still required before release and cannot be produced from this workspace.
- **Alternative:** a build-only wrapper. The source recommends against it.

## 5. How to answer

For each ID: **approve** (as the source recommends), **amend** (state the change), or **defer**.

- Approving D2, D2a, D10, D21, D22, D26 and D28 unblocks PR-1.1. That is pure code: models, registry, projection and status helpers, with no migration.
- PR-0.11 approval plus BLK-16 evidence unblocks the migration-bearing packages.

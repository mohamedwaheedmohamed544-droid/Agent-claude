<!-- Verbatim copy of COP V7.5 (handover V2, Appendix A) §11. Do not edit: the decision package and its test read it. -->
## 11. Decision register

| # | Decision | Status | Resolution or recommendation |
|---|---|---|---|
| P1-D1 | Base branch and baseline | **Resolved: Option B** | `main` unchanged; two-part baseline; PR-0.1 independent |
| P1-D2 | Context comes only from Facts; otherwise `unspecified` | Awaiting approval | Approve |
| P1-D2a | The `unverified` origin and the default-equal rule | Awaiting approval | Approve |
| P1-D3 | Keep the latest 100 versions | Awaiting approval (PR-1.2) | Approve |
| P1-D4 | Solo sign-up option | **Deferred** | Future UI and product decision |
| P1-D5 | `NEXUS_COP` off in production, on in tests | Awaiting approval (PR-1.3) | Approve |
| P1-D6 | Whether `org_admin` may write Facts in linked workspaces: Allow or Deny, with consequences in §5.7.3. **No default is applied.** | **Open: product-owner decision.** Blocks PR-1.5. | Recommend Deny (not approved) |
| P1-D7 | Fact history in `audit_logs`, subject to `retention.auditDays` | **Resolved** | — |
| P1-D8 | Confirmable keys (6) | Awaiting approval (PR-1.5) | Approve |
| P1-D9 | Facts by removed, demoted or deleted users stay valid | Awaiting approval (PR-1.5) | Approve |
| P1-D10 | The class matrix (§5.3, a rendering of `CLASS_POLICY`) and the projections (§5.4) | Awaiting approval (PR-1.1) | Approve |
| P1-D11 | Schedule: 5 attempts with delays +1 h, +6 h, +24 h, +72 h; daily cron | **Resolved** (the schedule is unchanged). the delays now apply after **completed** failures, and `failing` only after a completed 5th failure (P1-D19). | — |
| P1-D12 | Optional PR-0.10 for F-1 | Open | Your call |
| P1-D13 | Cron frequency daily | **Resolved** | — |
| P1-D14 | Limits: `STATEMENT_TIMEOUT` 5 s, `LOCK_TIMEOUT` 2 s (read path), at most 3 refresh transactions per call, and a COP read rate limit of 60 per minute per user per bucket (§4.8) | Awaiting approval (PR-1.3) | Approve |
| P1-D15 | Undo PR-1.5 by roll-forward only, R=(1,3,3) | Awaiting approval (PR-1.5) | Approve |
| P1-D16 | **Status semantics (§5.3a):** `meta.refreshStatus` (`ok`, `pending`, `failing`, `degraded`; precedence failing > degraded > pending > ok; `degraded` = INCOMPATIBLE or NEWER_UNREADABLE; `pending` includes `processing`) **and** `meta.conditions[]`, which lists every active condition. Both are class OPS. No error details. | **Open: needs product-owner approval** (PR-1.1 registry leaf, PR-1.5 route) | Approve |
| P1-D17 | **Revised:** the four-way tuple classification (EQUAL, NEWER, OLDER, INCOMPATIBLE), the release contract, the stored `fingerprint_version`, and the latest-row `FOR UPDATE` guard | Awaiting approval (rule in 1.1, column in 1.2, guard in 1.3) | Approve |
| P1-D18 | **Revised:** the fallback runs only for `55P03` in the lock phase on the read path; every `57014` is a FAILURE; rollback first; no queue write after a successful fallback | Awaiting approval (PR-1.3) | Approve |
| P1-D19 | The queue lifecycle (§4.6): a `processing` state with a 2-minute lease and a fencing token; `attempts` counts completed failures; `failing` after a completed 5th failure or after 5 consecutive observed expirations; attempt-first inline paths; one claim per statement within the cron budget (60 s in V7; since V7.4 the route-aware `RECONCILE_BUDGET` of §4.4c). **V7 adds** S3b/T6b and the CHECK `pending ⇒ abandoned_claims = 0`. | Awaiting approval (1.3 / 1.3b) | Approve |
| P1-D20 | **New:** the Facts validation schemas (§3.5), with database CHECKs for type, size and state/value consistency. Value domains are enforced in code and at build time. | Awaiting approval (PR-1.5) | Approve |
| P1-D21 | **New:** INCOMPATIBLE handling. No profile write (§4.1c), never FRESH, never serve the stored profile. Serve an in-memory build or 503. Admin `degraded`. Diagnostics in logs and counts only. The sweep excludes it; covered queue completion follows §4.1a. | Awaiting approval (PR-1.1 rule; PR-1.3 and 1.3b behaviour) | Approve |
| P1-D22 | The registry boundary (§5.6): schema, registry, `PUBLIC_PATH_MAP` and `INTERNAL_ONLY`; the path grammar; unknown input causes a whole-response 500; serialized re-check | Awaiting approval (PR-1.1) | Approve |
| P1-D23 | **New:** request-sequence coverage (§4.6.2). The global `cop_refresh_seq` with `CACHE 1`, `newest_request_seq`, covering cleanup (S1 and S3), and superseded success (T6b). | Awaiting approval (046, PR-1.3 / 1.3b) | Approve |
| P1-D24 | Which classes `org_admin` reads in **linked** workspaces: options (a)–(d), with the impact matrix in §5.7.3. **No default is applied.** | **Open: product-owner decision.** Blocks PR-1.1. | Recommend (c) for operational visibility without actor metadata/sensitive class; (d) for stricter minimization. Neither is approved. D6 Allow with either requires explicit resolution of UR9. |
| P1-D25 | Schema readiness (§6.3): the manifest; one query; a **per-process** cache (60 s when ready, 10 s when not ready, no caching while the database is unavailable); invalidation **only** on schema SQLSTATEs (`42P01`, `42703`, `42704`, `42P10`); a cron-forced recheck; 503 when not ready; no query while the flag is off | Open: internal; approval recommended (PR-1.2) | Approve |
| P1-D26 | **New:** the meaning of `confidence` and confirmation by origin only (§2). No change to the data model. | Awaiting approval (PR-1.1) | Approve |
| P1-D27 | **New:** a new request on a `failing` row **continues** the incident (T11). Only a covering success ends it. | Awaiting approval (PR-1.3) | Approve |
| P1-D28 | NEWER reading (§4.1b): **P_read**, **P_inputs** (strict in fallback builds) and **P_build**. 503 whenever a fallback build is not possible (LIM-8). "No profile writes" scope in §4.1c. | Open: internal; approval recommended (PR-1.1, PR-1.3) | Approve |
| P1-D29 | **New:** Hooks are invoked only after the triggering transaction commits, and every refresh goes through `refreshCop` (A-18, §4.6.2) | Awaiting approval (PR-1.3, 1.4a, 1.4b); internal | Approve |
| P1-D30 | **New:** COP response headers (§5.6.4): `Cache-Control: private, no-store`, `Vary: Cookie, Authorization, x-nexus-workspace`; conditional requests **ignored** (successful GET remains 200; errors retain status; never 304); ETag computed over the projection | Open: internal; approval recommended (PR-1.5) | Approve |
| P1-D31 | **New:** the attempt protocol (§4.4b): commit, then a separate recheck, then a new SQ and a new REPEATABLE READ transaction; a shared budget of 3; a recheck failure is recorded with no cleanup | Open: internal; approval recommended (PR-1.3) | Approve |
| P1-D32 | **Migration isolation (§6.5): options A, B or C**, analysed in §6.5 point 3; the guard decision table for B and C is in point 4 (GD1–GD11) | **Open: product or ops decision.** Blocks pushing any branch that carries a migration (BLK-16, BLK-17). | Recommend C with §6.5 safeguards; not approved |
| P1-D33 | **Timing (§4.4c):**<br>• deadlines: cron 45 s, hook 20 s, read and Facts 8 s, backfill 90 s per workspace;<br>• `RECONCILE_BUDGET` 120 s;<br>• route-aware `effectiveRemaining` with a 15 s safety margin;<br>• claim rule ≥ 80 s;<br>• one client per cron job;<br>• `LEASE` 120 s (unchanged);<br>• clamped statement timeouts and `idle_in_transaction_session_timeout` | Open: internal; approval recommended (PR-1.3, PR-1.3b) | Approve |
| P1-D34 | **Fail-closed authorization race handling (§5.7.4) and write-time authorization (§5.7.5):** L2 is the snapshot; L3 runs as fresh READ COMMITTED statement after existing-row lock wait and before mutation; permissions never rise above the snapshot; response classes R2 ∩ R3 for writes | Open: internal; approval recommended (PR-1.5) | Approve |
| P1-D35 | **New: lease-fenced profile write (§4.4c point 7):** `FOR SHARE` by token then post-lock live 25 s margin; LEASE_LOST if absent/false, CONFLICT on `40001`; guarantee is no mutation after committed reclaim/removal, not absolute wall-clock expiry | Open: internal; approval recommended (PR-1.3, PR-1.3b) | Approve |

---

## 12. PR readiness matrix

# Personalization — traceability matrix

**Status values:** verified complete, partial, missing, defective, blocked, unverified. Run numbers refer to `PERSONALIZATION_TEST_REPORT.md`.

| Requirement (handover) | Code | Tests | Evidence | Status |
|---|---|---|---|---|
| §5 Recover 0.0a | `tests/skills-acceptance.test.ts` (`be1e2ee`) | the suite itself | Runs #5 and #6 | **Verified complete** |
| §5 Recover 0.1 | `orchestrator/chat.ts`, `planner.ts` (`84622fc`) | `tests/planner-classification.test.ts` | Runs #5 and #6 | **Verified complete** (as a separate task; not sufficient for personalization) |
| §8.1 Guarded destructive resets | `tests/db-reset-guard.ts`, `global-setup*.ts`, `e2e/prepare-db.ts`, `signup-race.test.ts` (`d72dd2e`) | `db-reset-guard.test.ts` | Runs #1–#3, #5, #6, #8 | **Verified complete** (local). The scale suite was **not run**. |
| §8.1 Disposable local DBs, low-privilege role, marker | `scripts/test-db/provision-local.sh` | the live guard tests | Run #3 | **Verified complete** (local) |
| §8.1 Migration guard, both entry points (0.11) | — | DP1–DP15 (Appendix A) | — | **Blocked:** scope approval for the mechanism; production fingerprint unavailable |
| §8.1 CI-ready workflow draft | — | — | — | **Missing** (not started) |
| §6.3 Context-aware capability order, all reachable, multi-select | `recommend.ts`, `company-form.tsx` (`1680785`) | `onboarding-recommend.test.ts`, `onboarding-relevance.spec.ts` | Runs #6, #8, #10 | **Verified complete** (for the existing 6 industries) |
| §6.3 No silent loss when going back or changing context | `visibleHelpAreas` | unit test + E2E | Runs #6, #10 | **Verified complete** |
| §6.3 Server validation; relevance ≠ authorization; legacy IDs | `QuickAnswersSchema` (unchanged), additive `people_ops` | unit tests | Run #6 | **Verified complete** |
| §6.3 Internal HR vs recruitment agency | `expandQuick` (only `hiring` is remapped), `people_ops` → `hr` | unit tests | Run #6 | **Partial:** distinguished for selections; **an HR team in a non-HR industry needs D-P2** |
| §6.3 EN/AR, RTL, keyboard, mobile | i18n strings; `aria-expanded` toggle; `flex-wrap` footer (`b33b6b9`) | E2E | Run #10 | **Verified complete** for this step |
| §6.3 Individual users without a company | — | — | — | **Blocked:** D-P2 (D4 deferred in COP) |
| §6.3 Optional email | — | — | — | **Blocked:** D-P2 |
| §6.3 Only relevant agents and departments; reasons shown | `generateBlueprint` (existing) | unit test + E2E | Runs #6, #10 | **Partial:** the proposal is relevant (verified), but **seeded generic departments and agents remain** (G-2, G-3; D-P1) |
| §7 COP Phase 1 (1.1–1.5) | — | Appendix A tests | — | **Blocked:** D2, D2a, D10, D17, D21, D22, D26, D28 for 1.1; environment blockers for release |
| §9 Downstream audit | `PERSONALIZATION_FULL_AUDIT.md` | — | read-only inspection | **Verified complete** (audit); consumers **missing** |
| §9 BD and tender assumptions | Audit §3 | — | — | Onboarding fixed; seeding and templates **open** (G-2, G-5) |
| §11 14-scenario acceptance matrix | — | — | — | **Partial:** HR, Other and consulting only; the rest need D-P2 |
| §12 QA package | `NEXUS_QA_PACKAGE.zip` | — | `MANIFEST.sha256` | Delivered |

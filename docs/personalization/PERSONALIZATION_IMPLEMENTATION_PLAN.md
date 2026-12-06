# Personalization — implementation plan (hosted workspace)

> **Superseded** by `UNIVERSAL_PERSONALIZATION_PLAN.md` §16 and §16a (packages and priorities) and `DECISION_REGISTER.md` (decisions). Kept for history.

All work is in the hosted checkout. Branches are pushed for review with the owner's approval (OWN-2); **nothing is merged or deployed**.

| # | Work package | Scope | Gate | Status |
|---|---|---|---|---|
| 0.0a | Test cleanup isolation | `tests/skills-acceptance.test.ts` | — | **Recovered** (cherry-pick of `0f4c82c` as `be1e2ee`). Its suite passes in the full run. |
| 0.1 | Neutral planner classification | `orchestrator/chat.ts`, `planner.ts`, test | — | **Recovered** (`2582d1c` → `84622fc`). `tests/planner-classification.test.ts` passes. |
| 0.0b | Safe test infrastructure | Reset guard, provisioning, entry points | Authorized (handover §7.3) | **Done** (`d72dd2e`). Guard tests and the full suite pass. |
| ONB-1 | Onboarding relevance + internal-HR capability | `recommend.ts`, `company-form.tsx`, `schema.ts`, `catalog.ts`, i18n, tests | Authorized (handover §6, §10.3) | **Done.** See the test report. |
| 0.11 | Migration guard, both entry points | Appendix A §6.5 | D32 (C) approved; **exact mechanism scope** needs approval; production fingerprint DP13 unavailable here | Waiting for approval |
| 1.1 | COP pure model | Appendix A §1–§5 | D2, D2a, D10, D17, D21, D22, D26, D28 | **Blocked** (owner decisions) |
| 1.2 → 1.5 | COP storage, refresh, queue, hooks, Facts | Appendix A | 1.1, plus BLK-8, 9, 13, 15, 16 for release | Blocked |
| P-1 | Starter workforce and department cleanup | `agents/registry.ts`, `onboarding/store.ts` | **D-P1** | Waiting for decision |
| P-2 | Context questions (workspace type, teams, industries, optional email) | `schema.ts`, the forms, i18n, tests | **D-P2**; align with COP D8 | Waiting for decision |
| P-3 | Workflow template ranking | `workflows/templates.ts`, UI | After P-1 | Planned |
| P-4 | Context consumers (planner, runtime, NSIP) | §5 of the architecture doc | COP plus a consumer contract | Proposed |

**Stop conditions:**
- any destructive database action without the guard;
- any need for remote credentials;
- any change to billing, authorization or NSIP governance;
- any open decision that the work would have to assume.

# Personalization — architecture

Each item below is labelled **Approved / implemented**, **Approved design (not implemented)** or **Proposed (needs approval)**.

## 1. Layers (handover §9.1)

```text
Sign-up inputs (industry, size, language, help areas, email)
  -> recommendHelpAreas (deterministic relevance order)              [Approved / implemented: this change]
  -> expandQuick -> buildOperatingProfile -> generateBlueprint       [Existing, implemented]
  -> human review and approval -> generateWorkforce                  [Existing, implemented; G-3 open]
  -> COP: confirmed, permission-governed context (V7.5)              [Approved design, not implemented; gated]
  -> context consumers (planner, runtime, NSIP, UI, office)          [Proposed; needs a consumer contract]
```

## 2. Onboarding relevance (implemented)

- **Module:** `src/lib/onboarding/recommend.ts`. It is pure and client-safe: no model call, no database.
- **Input:** `{ industry?, size? }`, which the customer already supplied. Nothing is inferred from the email domain, signup method or member count.
- **Output:** `recommended` (ordered) and `more` (the rest), plus a bilingual reason and a `neutral` flag. Every key is always selectable.
- **No silent loss:** `visibleHelpAreas` always includes already-selected areas, even when collapsed or after the industry changes.
- **Server contract unchanged:** `QuickAnswersSchema` accepts any valid key for any industry. Relevance is **not** authorization.
- **Catalogue:**
  - One new additive key, `people_ops` (internal HR), mapped to function `hr` and work item `followup:employees`. The existing HR Coordinator role is triggered by it.
  - Legacy keys are unchanged, so saved answers still validate (unit test).
  - Only `hiring` is remapped to client recruitment for a recruitment business.

## 3. Test-database safety (implemented, PR-0.0b)

- **Guard:** `tests/db-reset-guard.ts`.
  - Pre-connection checks: opt-in, hosted indicators, libpq overrides, loopback host, port, allowlisted database, role, no URL parameters.
  - In-transaction checks: identity, not a superuser, loopback address, and a marker **owned by a superuser** naming the database.
- **Entry points routed through it:** `tests/global-setup.ts`, `tests/global-setup-scale.ts`, `tests/signup-race.test.ts` and `e2e/prepare-db.ts`.
- **Provisioning:** `scripts/test-db/provision-local.sh`.

## 4. COP (V7.5, Appendix A), not implemented

The handover §7.1 overlay approves D6 (Deny), D16, D24 (C), D32 (C), D33 (conditional), D34 and D35. Other decisions remain open (§7.1).

- **No COP data reaches prompts in Phase 1.** `workspaceContext` stays `unspecified` until confirmed through Facts.
- **Gates for the first work package (PR-1.1):** D2, D2a and D10, plus the 1.1 rules D17, D21, D22, D26 and D28.
- **Gate for PR-0.11:** scope approval of the exact runner and provenance mechanism (Appendix A §12).

## 5. Context consumers (proposed; not implemented, not approved)

For each consumer, a contract must fix:
- the allowed fields;
- user versus workspace scope;
- provenance (only `confirmed` facts drive behaviour);
- freshness;
- the fallback (neutral);
- read-time authorization;
- cache keys (workspace + COP version + caller class);
- a token budget (target ≤ 150 tokens of context per planner call);
- update and delete semantics;
- tests.

Customer context is wrapped as untrusted data, like memory today (`wrapUntrusted`), and never mixed into system instructions.

**Proposed order:**
1. UI recommendations (workflow template ranking): no prompt change.
2. NSIP ranking boost by confirmed industry, within the existing governance.
3. Planner context line.
4. Runtime context.

Each step needs explicit owner approval.

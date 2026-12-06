# Personalization — gap analysis

**Severity levels:**
- **S1:** the customer sees clearly wrong content.
- **S2:** relevance is missing.
- **S3:** quality or completeness.

"Owner decision" means the gap needs an explicit owner decision before it can be implemented. It is not a routine implementation choice.

| ID | Gap | Severity | Reproduction | Expected | Code | Status |
|---|---|---|---|---|---|---|
| G-1 | The capability step showed every area in a fixed order, sales and tenders first, whatever the industry | S1 | Sign up → "Recruitment & HR services" → step 3 | Areas for that context first; everything else reachable; selections kept | `company-form.tsx`, `recommend.ts` | **Fixed** on `personalization/hosted-integration`. Tested by unit tests and E2E. |
| G-1b | There was no internal-HR capability: only "Hiring & CV screening", which a recruitment business maps to *client* recruitment | S2 | Pick the HR industry → only hiring is available | Internal people work (onboarding, policies, job descriptions), staffed by the existing HR Coordinator | `schema.ts` `people_ops`; `catalog.ts` `hr_coordinator` trigger `followup:employees` | **Fixed** (additive keys; legacy keys unchanged) |
| G-2 | Every workspace is seeded with a generic starter workforce: 8 departments including Business Development, the Business Development Agent and a tender-focused document agent, **before** any proposal is approved | S1 | Open Agents or the Office right after sign-up | Only the orchestrator, or nothing, until the customer approves a proposal | `agents/registry.ts` `seedWorkspace`; `agents/catalog.ts` `SEED_DEPARTMENTS` | **Fixed (WF-1, `d70ceb2`)** for new workspaces; existing workspaces change only through approved proposals (UP-4) |
| G-3 | After an HR-only proposal is approved, the seeded generic departments stay (their agents are deactivated, but the departments remain and are visible) | S1 | Approve the HR proposal → Agents › Departments, and the Office | Departments match the approved workforce | `onboarding/store.ts` `generateWorkforce` (`departmentsRemoved` is never filled) | **Verified** (E2E database, workspace "Masar Advisory": blueprint departments delivery, documents, operations, research; workspace also keeps analytics, bizdev, marketing and writing with 0 active agents). **Open: owner decision D-P1** (removal changes existing customers' workspaces) |
| G-4 | Only 6 industries, so for example an HR team inside a construction firm has to pick "Recruitment & HR services" or "Other". There is no workspace type (individual or company) and no business-function or profession question. | S2 | Sign-up step 2 | Distinguish workspace type, industry and function without a long questionnaire | `schema.ts` `INDUSTRIES`, `QuickAnswersSchema` | **Fixed (ONB-2, `b16092c`):** workspace type, extensible industries and professions with custom entries, optional teams and objectives. COP D8 alignment of the industry Fact remains a COP decision. |
| G-5 | The workflow template library is generic, lists tender response first, and has no HR, support or operations template | S2 | Workflows › templates | Ranked by the approved workforce; HR template optional | `workflows/templates.ts` | **Fixed (UX-2):** relevant templates first, then general usefulness; none hidden |
| G-6 | The planner, runtime and NSIP read no workspace context beyond memory | S2 | — | Minimal, authorization-aware context consumer (handover §9.1) | `planner.ts`, `runner.ts`, `discovery.ts` | **Blocked on COP** (Phase 1 explicitly sends no COP data to prompts) and on a new consumer contract |
| G-7 | A company email choice is required at sign-up ("No company email" is offered) | S3 | Step 3 | Optional or progressive | `QuickAnswersSchema.email` | **Fixed (ONB-2):** email optional |
| G-8 | Individuals must enter a company name | S2 | Step 2 | A personal workspace path | `QuickAnswersSchema.companyName` | **Fixed (ONB-2):** individuals onboard without a company and get no departments (COP D4 stays deferred) |
| G-9 | Test resets trusted a "test" substring in the database name | Safety | — | Guarded resets | `tests/db-reset-guard.ts` | **Fixed** (PR-0.0b) |
| G-10 | COP Phase 1 is not implemented | Foundation | — | V7.5 work packages in order | — | **Blocked:** PR-1.1 needs D2, D2a, D10, D17, D21, D22, D26, D28; PR-0.11 needs scope approval (handover §7.3) |

## Owner decisions (superseded)

The options below were decided by the owner's universal-personalization directive. The current register is `DECISION_REGISTER.md`.

### D-P1: starter workforce and leftover departments
- (a) **Recommended.**
  - New workspaces are seeded with the orchestrator, the office zones and the Executive department only.
  - Specialist agents and departments are created only from an approved proposal, or added manually.
  - On approval, empty seeded departments the proposal doesn't use are removed, with an audit entry.
  - Existing workspaces are untouched unless an admin re-approves a proposal.
- (b) Keep seeding, but hide empty departments in the office and lists until they have an active agent.
- (c) Keep the current behaviour.

### D-P2: context questions at sign-up
- (a) **Recommended.**
  - Add one optional chip question, "Which teams will use Nexus?", reusing the existing `FUNCTIONS` keys. HR inside a construction company then becomes industry plus function.
  - Add industries: construction, e-commerce and retail, financial services, healthcare administration, education.
  - Add a "Just me" workspace type that hides company-only questions.
  - Make the email choice optional.
  - These are additive enum values and an optional field, with no database migration (answers are JSON). The COP `industry` Fact domain (D8) must be aligned before PR-1.5.
- (b) Only add industries.
- (c) No change.
| G-11 | Suggested prompts were fixed for everyone (2 of 4 business development) | S2 | Dashboard | Prompts from the active workforce | `capabilities/prompts.ts` | **Fixed (UX-1)** |

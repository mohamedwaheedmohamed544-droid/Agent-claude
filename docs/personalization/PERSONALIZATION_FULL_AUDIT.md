# Personalization — full audit (source-backed baseline)

- **Note:** this is the first-round audit. Later status is in `UNIVERSAL_PERSONALIZATION_PLAN.md` §2 and `UNIVERSAL_MODULE_TRACEABILITY.md`.
- **Checkout:** Claude Code hosted workspace, `/home/user/agent-claude`. This is **not** the owner's computer.
- **Base:** `origin/main` = `b55a1b258ed4e018675a1a77d00081c80ead3fff`.
- **Branch:** `personalization/hosted-integration`.
- **Method:** read-only inspection of the files named below, plus executed tests where stated (see `PERSONALIZATION_TEST_REPORT.md`).

**Status vocabulary:**
- **Personalized:** behaviour changes with the customer's stated context.
- **Isolated only:** the data is scoped per workspace, but its content is the same for everyone.
- **Generic:** the same for every customer.
- **Not consumed:** context exists, but this surface never reads it.

## 1. Where customer context comes from

| Producer | Persistence | What it holds |
|---|---|---|
| Sign-up step 2, `CompanyFields` (`src/components/onboarding/company-form.tsx`) | Answers JSON, via `saveQuickAnswers` (`src/lib/onboarding/store.ts`) into `company_profiles` | Company name, one of 6 industries, size, language. Country defaults to `SA` and is not asked. |
| Sign-up step 3, `NeedsFields` | Same | Help areas (1–N of 12 after this change) and the email provider |
| `expandQuick` (`src/lib/onboarding/schema.ts`) | Expanded `Answers` | Functions with status `help`, plus work items. Nothing is guessed: unknown fields stay empty. |
| `buildOperatingProfile` and `generateBlueprint` (`src/lib/onboarding/engine.ts`, `catalog.ts`) | `workforce_blueprints` | Recommended roles, departments, workflows and approval boundaries, each with a **basis** that traces back to the customer's answers |
| Full questionnaire (`STEPS`, `cleanStep`) | `company_profiles` | Richer answers: business type, objectives, challenges, functions with status, systems and priorities |
| Memory (`src/lib/memory/store.ts`) | Memory rows | Facts and preferences approved by users |
| COP (V7.5 Appendix A) | **Not implemented** (no migrations 045–047, no `src/lib/intelligence/cop`) | — |

## 2. Downstream surfaces

| Surface | Code | Reads context? | Status | Evidence |
|---|---|---|---|---|
| Capability step at sign-up | `NeedsFields` | Industry and size (new) | **Personalized** (after this change; before it, the full list in a fixed order with sales first) | `src/lib/onboarding/recommend.ts`; tests in `tests/onboarding-recommend.test.ts` and `e2e/onboarding-relevance.spec.ts` |
| Blueprint (proposal) | `generateBlueprint` | Functions, work items, objectives, challenges, priorities | **Personalized**. Roles fire only on strong triggers. Example: an HR-only selection gives exactly one agent, the HR Coordinator (verified by E2E). | `engine.ts:166` |
| Suggested prompts | `capabilities/prompts.ts`, `suggested-prompts.tsx` | Active capabilities | **Personalized (UX-1)**, with a refresh contract (plan §8.1) | `workspace-capabilities.test.ts`, `onboarding-relevance.spec.ts` |
| Approval → workforce | `approveAndGenerate` → `generateWorkforce` (`store.ts`) | The approved blueprint | **Partial.** Agents match the blueprint, and starter agents it doesn't reuse are deactivated. **The seeded generic departments stay** (`departmentsRemoved` is never filled). | `store.ts:186`, `store.ts:276–300` |
| Starter workforce | `ensureWorkspaceSeeded` → `starterWorkforce()` (`src/lib/agents/registry.ts`, `catalog.ts`) | Nothing | **Generic.** The first time a workspace opens agents, office or workflows, it is seeded with 8 departments (Executive, Research, Business Development, Document Management, Writing, Analytics, Operations, Marketing Intelligence) and the starter agents, including the Business Development Agent and a tender-focused document agent. This happens before any proposal is approved. | `catalog.ts:14–23`, `catalog.ts:124–160`; called from `agents/store.ts:26`, `office/state.ts`, `workflows/store.ts:38`, `api/office/settings` |
| Planner | `src/lib/orchestrator/planner.ts` | The roster and wrapped memory | **Not consumed** (no profile or blueprint context); the roster is per workspace | `planner.ts:126` |
| Agent runtime | `src/lib/agents/runner.ts` | The agent's own prompt, the skill index and approved memory | **Not consumed** | `runner.ts:139` |
| NSIP skill discovery | `src/lib/skills/discovery.ts` | Agent role, task, tools and workspace skill visibility | **Isolated and role-aware.** It doesn't use customer context, which is correct until an approved consumer contract exists. | `discovery.ts:2–30` |
| Workflow templates | `src/lib/workflows/templates.ts`, `store.ts` | The workspace's active capabilities | **Personalized order (UX-2):** relevant first, then general usefulness; none hidden. Content still has no HR, support or operations template (coverage backlog). | `store.ts` `listTemplates` |
| Blueprint workflow suggestions | `catalog.ts` `WorkflowDef` | Blueprint triggers | Personalized within the blueprint | `catalog.ts:196+` |
| 3D office | `src/lib/office/profiles.ts`, `office/state.ts` | The workspace's agents and departments | **Reflects the DB**, so it shows the generic seeded departments until they are removed | `profiles.ts:22` |
| Audit route | `src/app/api/audit/route.ts` | — | Out of scope until COP Facts exist (handover §7.4 side-channel review) | — |

## 3. Hard-coded sales and tender assumptions

| Location | Kind | Assessment |
|---|---|---|
| `HELP_AREAS` order (sales first) | UI default | **Was a universal default; fixed.** Now ordered by industry, with neutral suggestions for "Other". |
| `SEED_DEPARTMENTS`, `starterWorkforce` | Seed for every workspace | **An inappropriate universal default.** Needs an owner decision (gap G-2). |
| `templates.ts` `tender_response` first | Library order | **Fixed:** context-ranked (UX-2); first only for workspaces with a proposals capability |
| `agents/definitions.ts` (Business Development and document agents) | Starter definitions | Legitimate as optional capabilities; the problem is that they are seeded for everyone (G-2) |
| `skills/taxonomy.ts` tender and proposal domains | NSIP taxonomy | Appropriate: discovery matches by task, and nothing is forced |
| `relevantFunctions` (`schema.ts:267`) adds `proposals` for consulting, B2G or tenders | Full questionnaire | Appropriate and conditional |

## 4. Verified in this workspace

- **Unit and integration suite.** Recorded in `PERSONALIZATION_TEST_REPORT.md`.
- **Real browser E2E:**
  - recruitment & HR context → HR areas first;
  - sales and tenders hidden until "Show all areas";
  - selections survive Back and an industry change;
  - Arabic RTL;
  - mobile width with no horizontal overflow;
  - the final proposal has exactly 1 agent (HR Coordinator) and no Business Development or proposal roles.
- **Not verified:** live model quality (mock provider only), production data, Vercel, Neon.

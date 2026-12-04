# Nexus AI — Universal Platform Personalization: consolidated plan

- **Status:** planning plus partial implementation.
- **Not complete:** universal personalization is **not** complete (see §17, acceptance criteria).
- **Workspace:** Claude Code hosted checkout, branch `personalization/hosted-integration`.
- **Base:** `main` = `b55a1b2`.
- **Pushed to GitHub, not merged, no pull request, nothing deployed:**
  - `personalization/pr-0.0b-safe-test-infrastructure` (`d72dd2e`);
  - `personalization/onb-1-onboarding-relevance` (`b33b6b9`);
  - `personalization/hosted-integration` (`61d9974`).
  - Later commits are local until pushed.
- **Labels used throughout:**
  - **[Done]**: implemented and tested in this workspace;
  - **[Approved]**: authorized and not yet built;
  - **[Proposed]**: needs owner approval;
  - **[Decision]**: an open product decision (§15).

---

## 1. Direction correction

- The HR defect was one symptom. The problem is that personalization was driven by **one dimension (industry)** plus **fixed defaults**:
  - the starter workforce;
  - department seeding;
  - the workflow library order;
  - the suggested prompts.
- The correction is **one architecture**:
  1. a universal context model (§3);
  2. one capability registry, derived from the existing catalogues (§4);
  3. one deterministic resolver (§5);
  4. consumers that ask the resolver for relevance and ask the authorization layer for permission, never each other (§9).
- No per-industry code paths. Industry is metadata on capabilities, at the same level as functions, objectives and workspace type.
- The HR fix is kept as **one regression test** of the general behaviour, not as a special case.
  - Its one industry branch (`hiring` → recruitment for a recruitment business) is now data: `HelpArea.functionByIndustry`.

---

## 2. Current verified state

| Area | State | Evidence |
|---|---|---|
| Recovered 0.0a and 0.1 | [Done] | Full unit suite (test report) |
| Safe test databases (0.0b) | [Done] | 47 guard tests, full suite |
| Onboarding relevance (ONB-1) | [Done], now re-based on the registry | Unit tests + E2E |
| Mobile sign-up footer | [Done] | E2E |
| **Capability Intelligence Registry + resolver (UP-1)** | **[Done], local commit** | `src/lib/capabilities/*`; `tests/capabilities-universal.test.ts` (3,136-context grid, 12 capabilities × 6 industries, 66 capability pairs) |
| COP V7.5 | Design only, not implemented | Appendix A; gates in §10 |
| Blueprint engine (`generateBlueprint`) | Existing; already role-by-trigger | Verified for every capability × industry by the universal test |
| Starter workforce seeding | **Generic for every workspace** (gap G-2) | `agents/registry.ts` `seedWorkspace` |
| Unused departments after approval | **Stay, empty** (G-3, verified on the E2E database) | `onboarding/store.ts` |
| Planner, runtime, NSIP | No customer context beyond memory | `planner.ts:126`, `runner.ts:139`, `discovery.ts` |
| Suggested prompts (chat and dashboard) | **Fixed for everyone; 2 of 4 are business development** (G-11) | `components/chat/suggested-prompts.tsx:8-13` |
| Workflow template library | Fixed order, tender first (G-5) | `workflows/templates.ts` |

## 3. Universal customer context model

Each attribute has **one authoritative source** and a **provenance class**.

**Provenance classes:**
- **confirmed:** a COP Fact, through the approved confirmation flow.
- **provided:** the customer's answer in onboarding.
- **configured:** the approved workforce, settings or policy.
- **preference:** per user.
- **inferred:** resolver output. It is never stored as a fact.
- **transient:** the current task.

| Attribute | Scope | Authoritative source | Provenance | In COP Phase 1? | Status |
|---|---|---|---|---|---|
| Workspace type (individual / team / organization) | Workspace | Onboarding answer → COP `workspaceContext` Fact once confirmed | provided → confirmed | **Yes** (`workspaceContext`; `unspecified` until confirmed, D2) | UI [Decision D-P2] |
| Industry | Workspace | Answer (`company_profiles`) → COP `industry` Fact | provided → confirmed | **Yes** (domain must match the onboarding list, D8) | Answer [Done]; Fact [COP] |
| Country, timezone, language | Workspace | COP Facts | confirmed | Yes | [COP] |
| Organization size | Workspace | Answer → COP `organizationSize` | provided → confirmed | Yes | [COP] |
| **Business functions in use** (several) | Workspace | Answer (`structure.functions`) + approved blueprint | provided / configured | **No.** New contract **C-OPS** (not a seventh Fact key) | Resolver input [Done]; question [Decision D-P2] |
| Operating structure (departments) | Workspace | `departments` table (approved workforce) | configured | No | Existing |
| Objectives and operational needs | Workspace | Answer (`business.objectives`, `work.*`) | provided | No (C-OPS) | Resolver input [Done] |
| Selected capabilities | Workspace | Answer (`work.helpAreas`) | provided | No (C-OPS) | [Done] |
| Profession / role of a person | **User** | User profile (new optional field) | preference | No. Contract **C-USER** | [Proposed] |
| Working preferences (language, output format, tone) | User | `users.locale` (exists); memory `scope=user` preferences (exists) | preference | No | Partially existing |
| Existing systems / integration needs | Workspace | Answer (`systems`) + the actual `integrations` connections | provided / configured | No | Existing |
| Approval requirements | Workspace | Approval policies and blueprint settings (existing) | configured | No: **never** changed by personalization | Existing |
| Authorization | Workspace + user | Membership and roles (`auth/session.ts`), COP `CLASS_POLICY` | configured | COP for COP fields | Existing |
| Agent configuration | Agent | `agents` / `agent_versions` | configured | No | Existing |
| Task context | Task | Request, attachments, memory `scope=task` | transient | No | Existing |

**Rules:**
- Industry is never the only dimension.
- An explicit answer always beats an inference.
- An inference is never written as a fact. Only the COP confirmation flow creates `confirmed`.
- Individuals never need an organization, and department-dependent features degrade gracefully (§8).

## 4. Capability Intelligence Registry (UP-1, [Done])

- **Module:** `src/lib/capabilities/registry.ts`. One entry per capability:
  - **identity, label, demand signals:** `HELP_AREAS` (stable keys; legacy keys unchanged);
  - **relevance metadata:** `CAPABILITY_META`: domain, baseline, industry affinities (0–1, a hint and never a restriction), objectives, workspace types;
  - **derived, not copied:** roles (`ROLES` by trigger and function), workflows (`WORKFLOWS`), skills, tools, and the maximum risk (from the roles).
- **NSIP stays the skill source of truth.** The registry lists skill keys; NSIP discovery and governance decide what an agent is offered.
- **Many-to-many:**
  - a capability → several functions (`functionByIndustry`), roles and workflows;
  - a role → several capabilities;
  - several capabilities combine (tested on all 66 pairs).
- **Extension:** a new capability is one `HELP_AREAS` entry plus one `CAPABILITY_META` entry. Tests fail if a capability has no metadata, no role, or unknown references. No UI change is needed.
- **Unfamiliar industries:** "other" is neutral; explicit selections and functions still drive everything.
- **Custom requirements beyond the catalogue** ([Proposed] UP-6):
  - free text is stored as `provided` and shown to the reviewer;
  - optional *bounded* AI interpretation maps it to existing capability keys only;
  - mock-first, with a per-workspace cost cap, the result shown as a suggestion the customer confirms;
  - never needed for registration.
- **[Proposed] UP-2:** move the remaining industry branches in the **full questionnaire** (`relevantFunctions`, `schema.ts:267`) into the same metadata.

## 5. Context and relevance resolution (UP-1, [Done])

- **Module:** `src/lib/capabilities/resolve.ts`. Pure and deterministic: no model, no database.
- **Precedence:**
  1. explicit selection (weight 100);
  2. business function (10);
  3. objective (4);
  4. industry affinity (5 × affinity);
  5. baseline (1).
- **Workspace type** only lowers organization-only capabilities, and **never when the customer asked for them explicitly** (a bug found by the grid test and fixed).
- **Output:** a ranked list (nothing hidden), suggestions, a `neutral` flag, and per-capability **signals** that explain why.
- **Invariants tested on 3,136 contexts:**
  - nothing hidden;
  - deterministic;
  - explicit functions always suggested and ranked above every assumption;
  - every suggestion explained;
  - neutral context suggests no growth capability;
  - industry alone suggests growth capabilities only through metadata;
  - organization-only capabilities aren't suggested to individuals unless asked;
  - an explicit selection ranks first in every context.
- **Never:** grants a permission, tool, data access or approval exemption. The universal test asserts that every proposed agent's tools and risk stay within its role definition.

## 6. Onboarding integration

- **[Done]** The step-3 suggestions come from the resolver; a selection is never lost; EN/AR, RTL, mobile and keyboard work.
- **[Decision D-P2]** Sign-up context questions, all optional and none adding length for customers who skip them:
  - (a) workspace type ("Just me / a team / an organization"); "Just me" hides company-only questions and needs no company name;
  - (b) "Which teams will use Nexus?" (multi-select over `FUNCTIONS`), feeding `functions`;
  - (c) more industries;
  - (d) an optional email question.
  - No database migration (answers are JSON). The resolver already accepts these inputs.
- **[Proposed] UP-3:** the proposal page explains each agent with the resolver's signals and the blueprint basis ("because you chose Finance team + Monthly reports").

## 7. Dynamic workforce configuration

- **[Done, verified]** The proposal contains only roles justified by the selected demand and teams, for every capability × industry and for every pair.
- **[Decision D-P1]** No generic starter workforce before approval:
  - seed only the orchestrator, office zones and Executive;
  - on approval, remove *empty seeded* departments the proposal doesn't use (audited);
  - existing workspaces are untouched.
  - Individuals get **no departments**: agents report to the orchestrator.
- **[Proposed] UP-4, change proposals:**
  - when the context changes (new objective or function), generate a **new blueprint version** (the mechanism exists: versions and supersede);
  - its diff is shown as add / keep / deactivate;
  - manual customizations (custom duties, renamed departments, edited agents) are preserved and listed as "kept, customized";
  - nothing is applied without approval;
  - no automatic destructive change.

## 8. User experience personalization

| Surface | Plan |
|---|---|
| Suggested prompts (dashboard, chat) | **[Proposed] UX-1:** show only prompts whose agents are active in the workspace; add prompts per capability from the registry; neutral prompts when no workforce is approved. **No decision needed** for the filtering part (it uses the approved workforce). |
| Workflow templates | **[Proposed] UX-2:** rank by the approved workforce's capabilities (registry `workflows`); never remove templates; tender only first when the proposals capability is active |
| Dashboard empty states, examples | UX-1/UX-2 data |
| 3D office | Reflects departments and agents (existing). After D-P1 it shows only the approved structure; for individuals, an open-desk layout without department zones ([Proposed] UX-3) |
| Notifications, reports, analytics | Unchanged content; filters default to the user's active agents and functions ([Proposed] UX-4) |
| Language, RTL | Existing; all new strings bilingual (tested) |

## 9. Runtime context consumption ([Proposed]; needs COP and contract C-RT)

- **Context resolution:** `resolveTaskContext(workspace, user, task)` returns a **minimal, authorized, versioned** context block:
  - confirmed COP facts the caller's class may read;
  - active functions;
  - the user's preference language and format;
  - at most **150 tokens**;
  - wrapped with `wrapUntrusted("workspace_context", …)`;
  - never placed in system instructions.
- **Consumers, in order** (each needs separate approval):
  1. **Planner:** one context line for decomposition and routing. Routing stays limited to the active roster (`validatePlan`).
  2. **Runtime:** the same block for the executing agent, only when the step's skill domain uses it.
  3. **NSIP:** a ranking boost for skills in the active capability domains, inside the existing confidence thresholds and governance. It never adds a skill the agent's tools don't allow.
  4. **Meetings:** participants limited to active, relevant agents (existing eligibility check).
- **Caching:**
  - key = workspace + COP version + caller class + context-contract version;
  - prompt caching is preserved by putting the block after the stable prefix.
- **Never** the full profile; never across tenants (workspace id in every key and query); a missing context gives neutral behaviour.

## 10. COP integration

- **COP V7.5 remains the Phase 1 authority, unchanged.** It covers workspace type, industry, country, timezone, language and size as Facts with provenance, field-level authorization, refresh, queue, migration and audit rules.
- **Not covered, and must not be added to the six-key Facts schema:** functions, objectives, needs, capabilities, profession and preferences. They get separate **context contracts**:
  - **C-OPS** (workspace operating context; source: answers + approved blueprint);
  - **C-USER** (user preferences and profession);
  - **C-RT** (runtime projection).
- **Each contract defines:**
  - fields, scope and source;
  - provenance;
  - read authorization (reusing `CLASS_POLICY` classes where possible);
  - cache keys;
  - updates and deletion (`data-lifecycle.ts` export and purge);
  - tests.
- **Owner overlay applied:** D6 Deny, D16, D24 (C), D32 (C), D33, D34, D35 approved.
- **Gates still open:**
  - PR-1.1: D2, D2a, D10, D21, D22, D26, D28;
  - PR-0.11: the mechanism scope and the production fingerprint;
  - release: BLK-8, 9, 10, 13, 14, 15, 16.

## 11. Continuous personalization

- **Recommendations vs configuration:**
  - changing answers or objectives recomputes **recommendations** immediately (pure resolver);
  - the **configuration** (agents, departments, workflows) changes only through a new approved blueprint version (UP-4).
- **Learning:**
  - reuse memory (`scope=user/workspace`, approval status) and the existing learning and feedback module;
  - no new machine-learning infrastructure;
  - no cross-workspace data.
- **Adaptation signals** ([Proposed] UP-5): repeated task intents outside the active capabilities create a *suggestion* ("Add Finance reporting?"), shown to admins, never applied automatically.

## 12. Security and privacy

- Relevance ≠ authorization. Enforced by tests: tools and risk come from the role; server validation accepts any valid capability regardless of rank.
- Customer context is untrusted data (prompt-injection safe wrapping), minimized per task, and never in system prompts.
- Tenant isolation: workspace id in every query and cache key; there are existing tenancy E2E tests, and context consumers add their own.
- COP field classes and the audit side channel (handover §7.4) apply before any context is exposed through the API or audit.
- No production data, no production databases in tests (0.0b guard).

## 13. Cost and performance

- Registration and recommendations: **zero model calls**, all in the browser.
- Runtime context: at most 150 tokens per call, cached; only when the step needs it.
- Optional AI interpretation of custom requirements: a bounded token budget per workspace; mock in tests; disabled by default.
- No new paid services, vector stores or workers.

## 14. Existing customers

- Legacy capability keys are unchanged; saved answers validate (tested).
- D-P1 applies to **new** workspaces; existing ones change only by re-approval.
- Customized agents and departments are preserved (UP-4).
- Missing new context → neutral behaviour; no forced re-onboarding.

## 15. Decisions requiring approval

| ID | Decision | Options (recommended first) | Blocks |
|---|---|---|---|
| **D-P1** | Starter workforce and empty departments | (a) seed only the orchestrator and Executive; prune empty seeded departments on approval; individuals have no departments; (b) hide empty departments; (c) keep | UP-4, UX-3 |
| **D-P2** | Sign-up context questions | (a) workspace type + optional "teams" + more industries + optional email; (b) industries only; (c) none | Individuals, functions in onboarding |
| **D-C1** | Context contracts C-OPS, C-USER, C-RT (separate from COP Facts) | approve the structure in §10 / amend | Runtime consumers |
| **D-R1** | First runtime consumer | planner first / NSIP first / none yet | §9 |
| **D-A1** | Bounded AI interpretation of custom requirements | off / on with a token cap | UP-6 |
| COP | D2, D2a, D10, D21, D22, D26, D28; 0.11 scope | per Appendix A | COP PR-1.1, PR-0.11 |

## 16. Dependency-ordered packages

| # | Package | Depends on | Approval | Migration? |
|---|---|---|---|---|
| UP-1 | Registry + resolver + universal tests | — | Directive (this message) | No — **[Done]** |
| UX-1 | Suggested prompts from the approved workforce | UP-1 | Directive (uses approved configuration only) | No |
| UX-2 | Workflow template ranking | UP-1 | Directive | No |
| UP-2 | Full questionnaire on metadata | UP-1 | Directive | No |
| ONB-2 | Sign-up context questions | UP-1 | **D-P2** | No |
| WF-1 | Seeding and department pruning | — | **D-P1** | No schema change; data change on approval (audited) |
| UP-3 | Proposal explanations from signals | UP-1 | Directive | No |
| UP-4 | Change proposals on context change | WF-1 | D-P1 | No |
| COP 0.11 → 1.5 | Appendix A | Gates in §10 | COP decisions | 045–047 |
| CTX-1 | Context contracts C-OPS, C-USER | COP 1.1 | **D-C1** | Possibly one table (user profile) |
| RT-1..3 | Planner, runtime, NSIP consumers | CTX-1, COP 1.5 | **D-R1** | No |
| UP-5, UP-6 | Adaptation suggestions; AI interpretation | RT-1 | D-A1 | No |

## 17. Acceptance criteria (complete personalization)

1. Every capability, workspace type, industry and function combination in the grid passes the resolver invariants. **[met for UP-1]**
2. Every capability in every industry produces a proposal containing only justified roles. **[met]**
3. Individuals can onboard without a company. **[not met: D-P2]**
4. No agent or department exists that the customer didn't approve, apart from the orchestrator. **[not met: D-P1]**
5. Dashboard prompts, workflows and office reflect the approved configuration. **[not met: UX-1, UX-2, UX-3]**
6. Planner, runtime and NSIP use minimal authorized context, with tests for isolation, injection and cache keys. **[not met: COP + D-C1 + D-R1]**
7. Context changes produce approved change proposals; customizations are preserved. **[not met: UP-4]**
8. The 14-scenario journey test, registration → output, passes for each scenario with mock providers, plus a separate authorized live check. **[not met]**
9. No regressions: full unit and E2E suites, tenancy, NSIP and billing. **[met for the current scope; see test report]**

## 18. Test strategy

- **Registry-wide parameterized tests** (done): integrity, derivation, combinatorial grid, capability → proposal, pairs.
- **E2E scenarios:** one per **dimension pattern**, not per industry:
  - same industry + different functions;
  - same function + different industries;
  - multi-function;
  - individual + professional;
  - unknown industry + explicit;
  - changed requirements;
  - customized existing workspace;
  - out-of-recommendation selection;
  - incomplete context;
  - conflicting or unauthorized requests.
  - These need ONB-2 / WF-1 for the parts that depend on them; until then they are marked blocked, not passed.
- **Journey:** registration → proposal → approval → chat → plan → execution → deliverable, with the mock LLM. The existing `onboarding.spec.ts` and `ui.spec.ts` cover it for one context; it will be extended per pattern.
- **Security:** tenancy, authorization matrix (COP AZ tests), prompt injection in context fields, cache-key isolation, guard negative cases.

## 19. Release and rollback

- Each package is a separate branch off the previous one. Pushed for review **without merge**; the owner merges.
- No migrations in UP / UX / ONB / WF packages; rollback is a revert.
- COP follows Appendix A (roll-forward rules; flag off in production).
- Vercel note: each pushed branch gets a preview build, and `vercel-build` runs migrations; these packages add none. Preview database isolation stays unverified (BLK-16).

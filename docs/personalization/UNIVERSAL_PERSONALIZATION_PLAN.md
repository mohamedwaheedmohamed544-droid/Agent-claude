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

## 0. Independent QA review of UP-1 (commit `ce013eb`): findings and disposition

| # | Finding | Disposition | Where |
|---|---|---|---|
| 1 | The onboarding UI passes only industry and size to the resolver | **Accepted; pending D-P2.** The resolver and `recommendHelpAreas` already accept workspace type, functions and objectives; the sign-up questions that collect them need D-P2. The full questionnaire's functions and objectives can be connected without a decision (package UP-8). | §6 |
| 2 | 12 capabilities from the existing catalogue; no systematic coverage model | **Done (model) / proposed (extension).** Need-based axes, coverage rules, a measurement from code and a gap backlog. C-1 to C-5 use existing roles (UP-7). The two unreachable roles are pinned by a test. | `CAPABILITY_COVERAGE_MODEL.md` |
| 3 | `hasContext` ignored selections; the neutral path could drop a low-baseline selection | **Fixed.** Selections count as context and are always suggested first. Duplicate inputs count once. New tests: unknown industry, selections, multiple objectives, duplicates, conflicting context. | §5 |
| 4 | Aggregated `functionByIndustry` could mislead | **Fixed.** Relevance now uses `placementFor(capability, industry)`, the same rule the proposal uses. The union of placements is available only as `allPlacements` for coverage reports. A test checks, on the whole grid, that every function signal names the function the proposal will staff. | §4, §5 |
| 5 | Runtime cache key insufficient | **Corrected.** | §9.2 |
| 6 | No runtime authorization contracts | **Added** for user requests, agent execution, scheduled and background tasks. | §9.3 |
| 7 | Criterion 9 claimed without a full regression on the latest commit | **Corrected.** Pending until the entire suite passes on the commit under review; then the result is recorded with commit, commands and counts. | §17 |
| 8 | Remaining approved packages | **Done:** UX-1 contextual prompts, UX-2 template ranking, UP-2 questionnaire metadata, CI draft (manual-only). | §16 |
| 9 | COP decisions remain authoritative | Unchanged: only the owner's overlay decisions are treated as approved. | §10 |
| 10 | Preserve functionality and configurations | Starter workspaces keep the same four prompts and the same template order (tested); no data is changed. | §14 |
| 11 | No merge or deploy; no migration-bearing branch | No branch contains a migration. Branches are pushed for review only. | §19 |
| 12 | Update the plan and traceability | This section, plus `UNIVERSAL_MODULE_TRACEABILITY.md` | — |

## 0b. Second QA review (commit `e3780e1`): findings and disposition

| # | Finding | Disposition |
|---|---|---|
| QA-13 | `activeCapabilities` mixed applied and superseded mappings | **Fixed.** Each agent resolves from exactly one source; the newest blueprint mapping per slug wins (never a union of history). Regression tests: repeated applications, role change, slug reuse. |
| QA-14 | Manual, imported and customized agents | **Fixed.** New validated `workforce` metadata (`role` ∈ role catalogue, `capabilities` ∈ registry) on the agent version, set at blueprint approval and declarable for manual or imported agents. Order: declared > template > newest blueprint > seed > none. No migration (it lives in the version JSON). |
| QA-15 | Provisioning could adopt existing databases | **Fixed.** Every database the script creates gets superuser-owned provenance; existing databases without it are refused and left untouched; unsafe roles and memberships are refused. The reset guard requires provenance of kind `disposable`. Self-test: 23 cases. |
| QA-16 | Refresh after workforce changes and workspace switches | **Fixed.** Contract in §8.1, tested in the browser. |
| QA-17 | CI completeness | **Done.** Actions pinned to verified commit SHAs, separate scale job, commit-named artifacts (JUnit, HTML report, screenshots, traces), failure summary, provisioning self-test. Still manual-only. |
| QA-18 | Coverage expansion | **Done (C-1 to C-4)** with existing roles; no unreachable roles remain. See `CAPABILITY_COVERAGE_MODEL.md`. |
| QA-7 | Outdated statements | Corrected in this plan, the test report, the gap analysis, the audit, the implementation plan and the progress file. |
| QA-8 | One decision register | `DECISION_REGISTER.md`. D-P1, D-P2 and the D-C1 principle are recorded as **approved by the owner's directive** and are no longer asked. |
| QA-9 | Priorities | §16a |
| QA-10 | Continue independent work | Done above. Next: §16a. |

## 0c. Third QA review (integration commit `48f8759`): findings and disposition

| # | Finding | Disposition |
|---|---|---|
| QA-19 | The second generation pass rewrote a customized agent's relationships | **Fixed:** customized agents are skipped in the relationship pass |
| QA-20 | Department reuse overwrote customer renames | **Fixed:** departments with a non-blueprint `department.updated` audit entry are never renamed |
| QA-21 | Approval not bound to the reviewed change set | **Fixed:** `impactHash` covers the change set, every agent's version and lifecycle, and every department's name and colour. The API requires it; a stale hash is refused (409 `workforce_changed`). Concurrency: exactly one of several simultaneous approvals applies; a retry applies nothing twice. The residual window between the hash check and the mutation is closed in §0d (workforce lock). |
| QA-22 | Change notes are editable | **Fixed:** a server-written `provenance.source` on every agent version (user, blueprint, seed, starter) that clients cannot set or forge. Versions without provenance are conservatively treated as customized. Notes are no longer used. |
| QA-23 | Cleanup of unused system departments | **Done:** listed in the change set only when system-created (seed or blueprint), not customized, not Executive, and without any agent row (including tombstones) or occupied desk. Removed on approval only if listed in the verified change set and still removable inside the deleting transaction. Audited. |
| QA-24 | Needs not covered by any capability | **Done:** custom-only requirements are valid, invent no capability or agent, appear in the proposal as a review item, and are flagged (not copied) in the audit log for follow-up |
| QA-9/10 | COP authority; one decision package | `COP_DECISION_PACKAGE.md` (verbatim definitions, PR-0.11 mechanism). Superseded by §0d: CTX-1 adds no COP field, and runtime waits for the full prerequisite chain, not PR-1.1 alone |

## 0d. Fourth QA review (commit `7b15fe8`): findings and disposition

| # | Finding | Disposition |
|---|---|---|
| 1 | Gap between `impactHash` validation and workforce mutation | **Fixed:** every workforce mutation (agent create, update, lifecycle, delete, duplicate; department create, update, delete; starter team; blueprint approval) runs under one per-workspace lock (`src/lib/agents/workforce-lock.ts`, a PostgreSQL advisory lock, re-entrant within one approval). Approval holds it from the hash check to the last write, so a customer edit either lands before (hash refused, 409) or after (applied on top). Tested with concurrent edits during approval (`tests/qa4-concurrency.test.ts`). |
| 2 | Department deletion reported and audited even when skipped | **Fixed:** removal is bound to the reviewed department's id **and** key, re-validated with the full predicate under `FOR UPDATE` (system origin, no customer edits, no agents or tombstones, no occupied desk). `department.removed` is audited and reported only when the row was actually deleted. Customer-created or uncertain departments are never removable. |
| 3 | Scheduled and background runs inherited owner privileges | **Revised (spec):** explicit `created_by` principal, re-validated each run, capped to `member`, no owner fallback (§9.3, `CTX1_CONTEXT_CONTRACTS.md` §4.2) |
| 4 | C-OPS, C-USER, C-RT not reconciled with COP V7.5 | **Revised (spec):** every proposed field mapped to its exact COP path and class; non-COP fields (`activeCapabilities`, custom requirements, profession) **not** added to the public contract (`CTX1_CONTEXT_CONTRACTS.md` §2). New decisions CTX-D1 to CTX-D3. |
| 5, 6 | P1-D17 missing; package not reconciled with the source | **Fixed:** `COP_DECISION_PACKAGE.md` is generated from verbatim source copies (`sources/`) by `scripts/cop-decisions.ts`; `tests/cop-decision-package.test.ts` checks it. PR-1.1 set: D2, D2a, D10, **D17**, D21, D22, D26, D28. |
| 7 | Runtime dependency order unclear | **Clarified:** `CTX1_CONTEXT_CONTRACTS.md` §5: PR-1.1, PR-0.11, PR-1.2 → 1.5 with their decisions, BLK evidence, CTX-D1 and the spec approval, then RT-1 → RT-3 |
| 9 | Prepare PR-1.1 and PR-0.11 | **Prepared, not started:** `PR-1_1_EXECUTION.md`, `PR-0_11_EXECUTION.md` |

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
| Starter workforce seeding | **[Done] WF-1:** orchestrator + Executive only; the general-purpose team is an explicit, audited choice; existing workspaces unchanged | `agents/registry.ts` `seedWorkspace`, `applyStarterWorkforce`; `/api/workforce/starter` |
| Sign-up context | **[Done] ONB-2:** workspace type, industry or field (+ custom), profession (+ custom), optional teams, objectives, custom needs and email; individuals without a company or departments | `onboarding/schema.ts`, `company-form.tsx`, `engine.ts` |
| One context from any questionnaire | **[Done] UP-8:** `contextFromQuick` / `contextFromAnswers` | `capabilities/context.ts` |
| Workforce evolution | **[Done] UP-4:** a context change produces a new proposal; customized agents are kept (never overwritten or deactivated) and listed as kept | `onboarding/store.ts` `customizedSlugs`, `previewImpact` |
| Unused departments after approval | **Stay, empty** (G-3, verified on the E2E database) | `onboarding/store.ts` |
| Planner, runtime, NSIP | No customer context beyond memory | `planner.ts:126`, `runner.ts:139`, `discovery.ts` |
| Suggested prompts (chat and dashboard) | **[Done] UX-1:** from the workspace's active capabilities; refresh contract §8.1 | `capabilities/prompts.ts`, `suggested-prompts.tsx`, `/api/workspace/capabilities` |
| Workflow template library | **[Done] UX-2:** relevant first, then general usefulness; none hidden | `workflows/store.ts` `listTemplates` |
| Capability resolution of agents | **[Done]** one source per agent (declared > template > newest blueprint > seed) | `capabilities/workspace.ts` |
| Test-database provisioning | **[Done]** positive provenance; self-test | `scripts/test-db/*` |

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
| Suggested prompts (dashboard, chat) | **[Done] UX-1:** prompts whose capabilities the workspace's active agents provide, filled with neutral prompts; starter workspaces keep their previous four |
| Workflow templates | **[Done] UX-2:** relevant templates first, then by general usefulness; none hidden |
| Dashboard empty states, examples | UX-1/UX-2 data |
| 3D office | Reflects departments and agents (existing). After D-P1 it shows only the approved structure; for individuals, an open-desk layout without department zones ([Proposed] UX-3) |
| Notifications, reports, analytics | Unchanged content; filters default to the user's active agents and functions ([Proposed] UX-4) |
| Language, RTL | Existing; all new strings bilingual (tested) |

### 8.1 Refresh contract for capability-dependent UI (QA-16, [Done])

| Event | How the UI learns about it | Evidence |
|---|---|---|
| Agent created, edited, (de)activated, archived, deleted; proposal approved; onboarding saved; workspace or organization changed (in this tab) | `api()` sends `nexus:workforce-changed` after every successful non-GET request to `/api/agents*`, `/api/onboarding*`, `/api/workspaces*`, `/api/organizations*` or `/api/agent-templates*`; the prompt hook reloads | E2E: deactivating the HR agent removes the HR prompt without a page reload |
| The same changes made in another tab or by another person | Reload on window focus, plus every 2 minutes | E2E: reactivation restored on focus |
| Workspace switch | The request is keyed by workspace (`?ws=`); the server refuses with 409 if the session resolves to another workspace; the client drops responses for another workspace | E2E: 409 for the old workspace; the second workspace never shows the first's prompts; switching back restores them |
| Change detection | `revision` (hash of active agents, their current versions and blueprint states) | DB test: the revision changes on create, edit, deactivation and approval, is stable otherwise, and differs per workspace |

**Known limit:** a never-seeded workspace may show neutral prompts on its very first dashboard load, while starter seeding runs in parallel, until the next refresh. WF-1 (D-P1) removes generic seeding, which removes this case.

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
### 9.2 Caching (corrected after review finding 5)

- **Only workspace-level, non-request data may be cached:**
  - confirmed COP facts;
  - C-OPS (functions, objectives, capabilities).
- **Cache key** = workspace id + caller **identity** (user id) + caller authorization snapshot (effective kind and the class set R) + COP profile version and revision + C-OPS source revision (blueprint version and answers revision) + context-contract version + projection version.
  - Any change to membership, role, organization link or source revision produces a different key.
  - The value is the **projected** block for that caller, never the unprojected profile.
- **Never cached** across requests:
  - C-USER preferences, beyond the user's own cache entry keyed by user id and preference revision;
  - task context (request text, attachments, step inputs);
  - anything derived from them.
  - These are resolved per request and per step.
- **Provider prompt caching** keeps only the stable, non-personal prefix (system prompt, tools). The context block goes after the cache breakpoint, so personal data never enters a shared cache prefix.
- **Invalidation:** on a COP refresh, blueprint apply, answers save, membership change or preference change. Bumping the source revision is sufficient because it is part of the key. Entries are per process with a short TTL, as for the readiness cache, and never shared across instances.

### 9.3 Runtime authorization contracts (review finding 6)

The principle: **personalization may narrow or reorder; it never broadens.** Context is read with the *least* authority of the principals involved.

| Execution path | Principal | Context it may read | Re-check | Never |
|---|---|---|---|---|
| **User request** (chat, dashboard, workflow run started by a person) | The signed-in member, with their effective kind (viewer, member, ws_admin, ws_owner, org_admin) | COP classes in R(kind) (`CLASS_POLICY`); C-OPS fields their role can see in the UI; their own C-USER | At request start (session, as today) and again inside any write transaction (COP L3 semantics) | Another user's preferences; classes outside R(kind) |
| **Agent execution** (a step run by an agent for a request) | The **intersection** of the requesting member's authorization and the agent's clearance (data classification, tools, risk level) | The block resolved for the requester, minus fields above the agent's clearance; skills limited by NSIP governance and the agent's tools | Per step, before resolving context | Raising the agent's tools, risk or data clearance; context from another workspace |
| **Scheduled or background task** (schedules, workflow triggers, webhooks) | The person who **explicitly authorized** the run (its `created_by`), re-validated with `getMembership()` at every run. **Never the workspace owner by default, never inherited** (revised after the fourth QA review; `CTX1_CONTEXT_CONTRACTS.md` §4.2) | `min(current kind, member)`, capped by the agent's clearance: classes A and B at most. Principal no longer a member → no context; the schedule is paused (existing `startRun` behaviour). No fallback to an owner or admin | At every run start | Owner privileges; widening after the creator is promoted; changing principal without that person's explicit re-authorization |
| **System jobs** (cron housekeeping, COP refresh, drift sweep, reconcile) | System | Only what COP §4 needs to build the profile; nothing goes to a model | — | Sending COP data to prompts (Phase 1 rule) |

Tests to add with RT-1: one per row × kind (allowed and denied), plus revocation between schedule creation and run, plus an agent clearance lower than the requester's.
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
  - PR-1.1: D2, D2a, D10, D17, D21, D22, D26, D28;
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

## 15. Decisions

**The single, consolidated register is `DECISION_REGISTER.md`** (QA-8).

- **Approved by the owner, not asked again:**
  - the COP overlay (D6, D16, D24 C, D32 C, D33, D34, D35);
  - branches without merge;
  - the universal architecture;
  - **D-P1** and **D-P2** in substance (directive §3, §6, §9);
  - the **D-C1 principle** (directive §7);
  - capability extension.
- **Still open:**
  - D-R1 (context in AI prompts, and which consumer first);
  - D-A1 (cost cap for AI interpretation);
  - D-I1 (more industries, tied to COP D8);
  - merges;
  - remote CI;
  - the open COP decisions;
  - PR-0.11 mechanism scope.

## 16. Dependency-ordered packages

| # | Package | Depends on | Approval | Migration? |
|---|---|---|---|---|
| UP-1 | Registry + resolver + universal tests (+ review fixes F3, F4) | — | Directive (this message) | No — **[Done]** |
| UX-1 | Suggested prompts from the workspace's active capabilities (`/api/workspace/capabilities`, read-only) | UP-1 | Directive (uses approved configuration only) | No — **[Done]** |
| UX-2 | Workflow template ranking (relevant first; the rest by general usefulness; none hidden) | UP-1 | Directive | No — **[Done]** |
| UP-2 | Full questionnaire on metadata (`FUNCTION_APPLICABILITY`; equivalence over 2,240 combinations) | UP-1 | Directive | No — **[Done]** |
| CI-1 | Test workflow draft, `workflow_dispatch` only, runner-local PostgreSQL, mock provider, no secrets | 0.0b | Handover §8.1 | No — **[Done, not run remotely]** |
| UP-7 | Coverage extension C-1 to C-4 (existing roles only; the planned C-5 duplicated the existing admin capability and was dropped) | UP-1 | Owner directive §4 + QA-18 | No — **[Done]** |
| QA-13/14/16 | Agent capability resolution; validated `workforce` metadata; refresh contract | UX-1 | QA review | No — **[Done]** |
| QA-15 | Provenance-based provisioning + self-test; guard requires provenance | 0.0b | QA review | No — **[Done]** |
| UP-8 | Full questionnaire: pass its functions and objectives to the resolver | UP-1 | Directive | No |
| ONB-2 + UP-8 | Universal adaptive onboarding; one context builder | UP-1 | D-P2, D-I1 approved | No — **[Done]** (`b16092c`) |
| WF-1 | No generic specialist seeding; explicit starter choice; departments from proposals | — | D-P1 approved | No — **[Done]** (`d70ceb2`) |
| UP-4 | Controlled workforce evolution; customized agents kept | WF-1 | Directive §9, §10 | No — **[Done]** (`ca55d9e`) |
| UP-3 | Proposal explanations from signals | UP-1 | Directive | No |
| UP-4 | Change proposals on context change | WF-1 | D-P1 | No |
| COP 0.11 → 1.5 | Appendix A | Gates in §10 | COP decisions | 045–047 |
| CTX-1 | Context contracts C-OPS, C-USER | COP 1.1 | **D-C1** | Possibly one table (user profile) |
| RT-1..3 | Planner, runtime, NSIP consumers | CTX-1, COP 1.5 | **D-R1** | No |
| UP-5, UP-6 | Adaptation suggestions; AI interpretation | RT-1 | D-A1 | No |

### 16a. Priority order toward onboarding-to-runtime personalization (QA-9)

1. **WF-1:** workforce configuration (D-P1 approved). Removes the generic starter team. This is the largest remaining source of irrelevant agents and departments. The E2E suites that assume eight starter agents (office, agents, ui) are updated in the same package.
2. **ONB-2:** onboarding context (D-P2 approved). Workspace type, teams and objectives reach the resolver from sign-up and the full questionnaire (UP-8), with individuals onboarding without a company.
3. **UP-4:** change proposals when context changes, preserving customizations.
4. **COP foundation:** as soon as D2, D2a, D10, D17, D21, D22, D26 and D28 are approved: PR-0.11 (mechanism scope), then PR-1.1 → 1.5. No migration-bearing branch is pushed before BLK-16 / BLK-13 evidence.
5. **CTX-1 contracts:** C-OPS, C-USER, C-RT (D-C1 principle approved; revision 2 reconciled with COP V7.5, submitted for review).
6. **RT-1 to RT-3:** runtime consumers (D-R1), only after the full prerequisite chain in `CTX1_CONTEXT_CONTRACTS.md` §5, including CTX-D1. PR-1.1 alone is not enough.

## 17. Acceptance criteria (complete personalization)

1. Every capability, workspace type, industry and function combination in the grid passes the resolver invariants. **[met for UP-1]**
2. Every capability in every industry produces a proposal containing only justified roles. **[met]**
3. Individuals can onboard without a company. **[met: ONB-2; browser scenario "individual professional"]**
4. No agent or department exists that the customer didn't approve, apart from the orchestrator. **[met for new workspaces: WF-1; existing workspaces keep their configuration by design and change only through approved proposals (UP-4)]**
5. Dashboard prompts, workflows and office reflect the approved configuration. **[partly met: prompts and templates (UX-1, UX-2) done; office (UX-3) after WF-1]**
6. Planner, runtime and NSIP use minimal authorized context, with tests for isolation, injection and cache keys. **[not met: COP + D-C1 + D-R1]**
7. Context changes produce approved change proposals; customizations are preserved. **[met: UP-4]**
8. The 14-scenario journey test, registration → output, passes for each scenario with mock providers, plus a separate authorized live check. **[not met]**
9. No regressions: full unit and E2E suites (all projects), the scale suite, tenancy, NSIP and billing, **executed on the commit under review**. **[met for commit `2688213`: provisioning self-test 23/23, unit 1,322/1,322, every E2E project 84/84, scale 5/5, build OK (test report run #21). Pending again for any later code commit until it is re-run.]**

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

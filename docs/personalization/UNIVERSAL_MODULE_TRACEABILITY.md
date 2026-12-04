# Universal personalization — module-level traceability

**Columns** (the owner's directive §8):
1. context required;
2. origin;
3. resolution;
4. authorization;
5. behaviour influence;
6. propagation;
7. when missing;
8. tenant isolation;
9. tests.

**State values:**
- **Verified:** read in source in this workspace, and tested where stated.
- **Inspected:** read in source, not tested for personalization.
- **Not inspected:** to verify at the start of its package.

Section numbers like §3 refer to `UNIVERSAL_PERSONALIZATION_PLAN.md`. Capability changes (CAP_META, HELP_AREAS) live in `src/lib/capabilities/registry.ts` and `src/lib/onboarding/schema.ts`.

| Module (code) | 1 Context | 2 Origin | 3 Resolution | 4 Authorization | 5 Influence | 6 Propagation | 7 Missing | 8 Isolation | 9 Tests | State / package |
|---|---|---|---|---|---|---|---|---|---|---|
| Sign-up and onboarding (`onboarding/*`, `company-form.tsx`, `capabilities/context.ts`) | Workspace type, industry (+ custom), profession (+ custom), teams, objectives, capabilities, custom needs, email (optional) | Customer answers | `contextFromQuick` → `resolveCapabilities` | The server validates keys | Suggestion order and reasons; individuals without company or departments | Live, as answers change | Neutral suggestions (also when the context matches nothing) | Per sign-up | `onboarding-universal.test` (864 combinations, UP-8 grid), `onboarding-universal.spec` | **Done** · ONB-2, UP-8 |
| Capability registry (`capabilities/registry.ts`) | — | `HELP_AREAS`, `CAPABILITY_META`, `ROLES`, `WORKFLOWS` | Derivation at load; `placementFor` for the industry | n/a (code data) | Single source for relevance | Code change + tests | n/a | n/a | Registry integrity; coverage pins (`KNOWN_UNREACHABLE_ROLES`) | **Verified** · UP-1, coverage model |
| Full questionnaire (`schema.ts` `relevantFunctions`) | Industry, business type, revenue channels | Answers | `FUNCTION_APPLICABILITY` metadata | Admin answers | Which functions are asked | Live | All `always` functions | Per workspace | Equivalence test, 2,240 combinations | **Done** · UP-2 |
| Agent capability resolution (`capabilities/workspace.ts`, agent `workforce` metadata) | Active agents' role or capabilities | Agent version config (`workforce`, validated) > `template_key` > newest blueprint mapping per slug > seed slug | `resolveAgent` (one source per agent) | Admin-only agent writes (existing); validation rejects unknown roles or capabilities | Relevance only (prompts, template order); never permissions | `revision` + refresh contract (plan §8.1) | Agent contributes nothing (`none`) | Workspace id in every query; slugs never reused | `workspace-capabilities.test` (role change, repeated applications, slug reuse, manual/imported/declared, revision) | **Done** · QA-13/14/16 |
| Test-database provisioning (`scripts/test-db/provision-local.sh`, `provision-selftest.sh`, `tests/db-reset-guard.ts`) | — | Local superuser over the Unix socket | Positive provenance (superuser-owned) for every database; role attribute and membership checks | Local superuser only | Which databases tests may reset | — | Refuse; leave untouched | Loopback / socket only | Self-test (23 cases); guard tests (49) | **Done** · QA-15 |
| CI (`.github/workflows/ci.yml`) | — | — | — | No secrets; `contents: read`; actions pinned to verified SHAs | — | — | — | Runner-local database | Manual dispatch only; separate scale job; commit-named artifacts; failure summary | **Draft, complete** · CI-1 / QA-17 |
| Blueprint / proposal (`onboarding/engine.ts`) | Expanded answers | `company_profiles` | Trigger × function | Admin creates and approves (existing) | Roles, departments, workflows, approvals | New version on change (existing) | No agents if no demand | Workspace id | Capability × industry and pair tests | **Verified** · UP-3, UP-4 proposed |
| Approval → workforce (`onboarding/store.ts`) | Approved blueprint; customization state (server provenance, QA-22); department customizations (audit, QA-20); reviewed change set (`impactHash`, QA-21) | `workforce_blueprints`, agent versions | `previewImpact` (create / reconfigure / deactivate / keep customized) | Admin; audited | Agents created, reconfigured or deactivated; **customized agents kept** | On approval only | — | Workspace id | `onboarding-store.test`, `up4-evolution.test`, `qa3-workforce-safety.test`, E2E | **Done** · WF-1, UP-4, QA-19 to QA-24 |
| Starter seeding (`agents/registry.ts`) | none | — | Minimal seed; explicit `applyStarterWorkforce` | Starter choice: admin only (403 for members, E2E) | Orchestrator + Executive only before approval | On explicit choice or approval | — | Workspace id | `wf1-workforce.test` (16 capabilities, office layout, journey), E2E team choice | **Done** · WF-1 |
| Agents and responsibilities (`agents/*`, agent management UI) | Approved role, customer duties | `agents`, `agent_versions` | — | Admin (existing; E2E "only admins") | Prompt, tools, skills | Version history | — | Workspace id | `agent-management.test`, `agents.spec` | **Inspected** · UP-4 preserves customizations |
| Departments and structure (`departments`) | Approved functions | Blueprint or admin | — | Admin | Office zones, grouping | On approval | Individuals: none (D-P1) | Workspace id | `office.spec` | **Inspected** · WF-1 |
| Agent creation and recommendations ("Ask Rashed", builder) | Capabilities in use | C-OPS | Resolver | Admin | Suggested templates | On request | Neutral list | Workspace id | `agents.spec` Test 7 | **Inspected** · UX later |
| CTX-1 contracts (`CTX1_CONTEXT_CONTRACTS.md`) | C-OPS, C-USER, C-RT | COP registry extensions (no new store) | `projectCop` | COP `CLASS_POLICY` + plan §9.3 | — | Source revisions | Neutral | Workspace id | Spec §6 | **Specified, awaiting review; depends on COP PR-1.1** |
| Orchestration / planning (`orchestrator/planner.ts`) | Minimal context block | COP + C-OPS (cacheable); C-USER and task context (never cached across requests) | `resolveTaskContext` (proposed) | Plan §9.3 contracts (user request / agent / scheduled) | Decomposition, routing within the active roster | Cache key per plan §9.2 (identity, authorization snapshot, source revisions, contract version) | Today's behaviour (memory only) | Workspace + user in key | Planner tests + per-path authorization, revocation, isolation and injection tests | **Verified: no customer context today** · RT-1 (D-R1) |
| Task classification (`orchestrator/chat.ts` 0.1) | Memory and files included | Request | Existing classifier | Data classification | Caching and routing class | — | — | — | `planner-classification.test` | **Verified** (0.1) |
| Agent routing | Active roster | DB | `validatePlan` | Roster = approved agents | Only active agents | Roster change | — | Workspace id | `orchestration.test` | **Inspected** |
| Execution prompts (`agents/runner.ts`) | Context block (when the step needs it) | C-RT | Resolver | Agent clearance + caller | Output language and format, domain hints | Cache key | Today's behaviour | Workspace id | New tests | **Verified: none today** · RT-2 |
| Meetings (`meeting-convene`) | Relevant active agents | Roster | Existing eligibility | Existing | Participants | — | — | Workspace id | `meeting-convene.test` | **Inspected** |
| Multi-agent collaboration | Roster + plan | DB | Planner | Existing | — | — | — | — | `orchestration.test` | **Inspected** |
| Skills discovery and ranking (`skills/discovery.ts`) | Active capability domains | Registry + C-OPS | Ranking boost inside the thresholds | NSIP governance; tools held by the agent | Order only | Cache key + version | Today's behaviour | Workspace-visible skills only | `skills-*`, new boost tests | **Inspected** · RT-3 |
| Workflows (`workflows/templates.ts`, `workflows/store.ts` `listTemplates`) | Active capabilities | `activeCapabilities` | Relevant first, then general usefulness, then catalogue order | Existing publish and approval | Order and a `relevant` flag; nothing removed | Next load | General usefulness (no tender first) | Workspace id | `workspace-capabilities.test`, `workflows.spec` | **Done** · UX-2 |
| Dashboard and suggested prompts (`dashboard.tsx`, `suggested-prompts.tsx`, `capabilities/prompts.ts`) | Active capabilities | `activeCapabilities` (active agents → blueprint roles / starter reuse → registry) | `selectPrompts`; neutral fill | Viewer+ (`workspaceRoute` GET), same data the dashboard already shows | Which prompts and agents are shown | Next page load | Neutral prompts | Workspace id in the query; isolation tested | `workspace-capabilities.test` (pure + DB, isolation), `onboarding-relevance.spec` (dashboard after HR approval) | **Done** · UX-1 |
| Task management | Functions (filters) | C-OPS | — | Existing | Default filters | — | All | Workspace id | — | **Not inspected** · UX-4 |
| Suggested actions / notifications | Active capabilities | C-OPS | Resolver | Existing | Which suggestions appear | — | None | Workspace + user | — | **Not inspected** · UX-4 |
| Knowledge base (`knowledge/*`) | — (content is the customer's) | — | — | Existing classification | None planned | — | — | Workspace id | `knowledge.test` | **Inspected**, no change |
| Memory (`memory/store.ts`, scopes user/workspace/task/agent) | Preferences, facts (approved) | Users and agents | Existing search | Existing (`memory-permissions.test`) | Already in planner and runtime | Approval status | — | Workspace + user | Existing | **Verified**; reused for preferences (C-USER) |
| Reports and analytics | Functions (default views) | C-OPS | — | Existing roles | Default views | — | All | Workspace id | — | **Not inspected** · UX-4 |
| Output formats | User preference (format, language) | C-USER, `users.locale` | — | User | Deliverable language and format | Per request | Interface language | User id | New | **Inspected** (`locale` exists) · C-USER |
| 3D office (`office/*`) | Departments, agents | DB | — | Existing | Layout | Live events | Open desks for individuals (UX-3) | Workspace id | `office.spec` | **Inspected** · WF-1, UX-3 |
| Integrations (`integrations/*`) | Systems in use | Answers + connections | — | Admin connect (existing) | Which connectors are suggested | On connect | Optional | Workspace id | `integrations.test` | **Inspected** |
| Workspace settings | Approval policy | Settings | — | Admin | **Never changed by personalization** | — | — | Workspace id | `hardening.spec` | **Inspected** |
| User preferences (`users`) | Locale, theme, (profession) | User | — | Self | Language, format | Immediate | Defaults | User id | — | **Inspected** · C-USER |
| Arabic / English | All new strings | i18n | — | — | Every surface | — | English fallback | — | `i18n-plurals.test`, RTL E2E | **Verified** for new strings |
| COP (`intelligence/cop`, Appendix A) | Facts | Facts API | `projectCop` | `CLASS_POLICY`, L1–L3 | Confirmed context | Refresh queue | `unspecified` | Workspace id | Appendix A tests | **Not implemented** · gated |
| Audit and export (`api/audit`, `data-lifecycle.ts`) | Context records | All stores | — | Admin; COP class review (§7.4) | Export and purge of new contracts | — | — | Workspace id | `data-lifecycle.test` | **Inspected** · CTX-1 must register new tables |
| Billing (`billing/*`) | none | — | — | — | **No personalization** | — | — | — | Existing suite | Unchanged |
| Existing customer compatibility | Saved answers | `company_profiles` | Legacy keys | — | Neutral when new fields are missing | No forced re-onboarding | Neutral | — | Legacy-key test | **Verified** |
| Workforce mutations (`agents/registry.ts`, `onboarding/store.ts`) | Agents, departments | DB | — | Admin (existing) | Approved proposals only | Per-workspace workforce lock (fourth QA review) | — | Workspace id | `qa4-concurrency.test`, `qa3-workforce-safety.test` | **Verified** · item 1, 2 |
| Scheduled and background runs (`schedules/store.ts`, `workflows/triggers.ts`) | Run principal | `created_by` | — | `getMembership()` at each run (existing) | Context (future): `min(kind, member)` | Each run | No context | Workspace id | Future CTX-1 tests (§7) | **Inspected** · CTX-1 §4.2 (spec) |
| COP decision package | §11, §12, §6.5 verbatim | `docs/personalization/sources/` | — | — | — | Regenerated by `scripts/cop-decisions.ts` | — | — | `cop-decision-package.test` | **Verified** · items 5, 6 |

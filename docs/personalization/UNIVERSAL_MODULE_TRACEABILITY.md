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
| Sign-up and onboarding (`onboarding/*`, `(auth)/auth-form.tsx`) | Workspace type, industry, size, language, functions, objectives, selected capabilities | Customer answers | `resolveCapabilities` | None needed (own answers); the server validates keys | Suggestion order, reasons | Live, as answers change | Neutral suggestions | Per sign-up | `onboarding-recommend`, `capabilities-universal`, `onboarding-relevance.spec` | **Verified** · UP-1 done, ONB-2 needs D-P2 |
| Capability registry (`capabilities/registry.ts`) | — | `HELP_AREAS`, `CAPABILITY_META`, `ROLES`, `WORKFLOWS` | Derivation at load | n/a (code data) | Single source for relevance | Code change + tests | n/a | n/a | Registry integrity tests | **Verified** · UP-1 |
| Blueprint / proposal (`onboarding/engine.ts`) | Expanded answers | `company_profiles` | Trigger × function | Admin creates and approves (existing) | Roles, departments, workflows, approvals | New version on change (existing) | No agents if no demand | Workspace id | Capability × industry and pair tests | **Verified** · UP-3, UP-4 proposed |
| Approval → workforce (`onboarding/store.ts`) | Approved blueprint | `workforce_blueprints` | Apply | Admin; audited | Agents created or deactivated | On approval only | — | Workspace id | `onboarding-store.test`, E2E | **Verified** · gap G-3 (D-P1) |
| Starter seeding (`agents/registry.ts`, `agents/catalog.ts`) | none (generic) | Code | — | — | **Generic departments and agents for all** | First access | — | Workspace id | — | **Verified gap G-2** · WF-1 (D-P1) |
| Agents and responsibilities (`agents/*`, agent management UI) | Approved role, customer duties | `agents`, `agent_versions` | — | Admin (existing; E2E "only admins") | Prompt, tools, skills | Version history | — | Workspace id | `agent-management.test`, `agents.spec` | **Inspected** · UP-4 preserves customizations |
| Departments and structure (`departments`) | Approved functions | Blueprint or admin | — | Admin | Office zones, grouping | On approval | Individuals: none (D-P1) | Workspace id | `office.spec` | **Inspected** · WF-1 |
| Agent creation and recommendations ("Ask Rashed", builder) | Capabilities in use | C-OPS | Resolver | Admin | Suggested templates | On request | Neutral list | Workspace id | `agents.spec` Test 7 | **Inspected** · UX later |
| Orchestration / planning (`orchestrator/planner.ts`) | Minimal context block | COP + C-OPS + C-USER | `resolveTaskContext` (proposed) | Caller class (COP) | Decomposition, routing within the active roster | Version-keyed cache | Today's behaviour (memory only) | Workspace id in key | Planner tests + new isolation and injection tests | **Verified: no customer context today** · RT-1 (D-R1) |
| Task classification (`orchestrator/chat.ts` 0.1) | Memory and files included | Request | Existing classifier | Data classification | Caching and routing class | — | — | — | `planner-classification.test` | **Verified** (0.1) |
| Agent routing | Active roster | DB | `validatePlan` | Roster = approved agents | Only active agents | Roster change | — | Workspace id | `orchestration.test` | **Inspected** |
| Execution prompts (`agents/runner.ts`) | Context block (when the step needs it) | C-RT | Resolver | Agent clearance + caller | Output language and format, domain hints | Cache key | Today's behaviour | Workspace id | New tests | **Verified: none today** · RT-2 |
| Meetings (`meeting-convene`) | Relevant active agents | Roster | Existing eligibility | Existing | Participants | — | — | Workspace id | `meeting-convene.test` | **Inspected** |
| Multi-agent collaboration | Roster + plan | DB | Planner | Existing | — | — | — | — | `orchestration.test` | **Inspected** |
| Skills discovery and ranking (`skills/discovery.ts`) | Active capability domains | Registry + C-OPS | Ranking boost inside the thresholds | NSIP governance; tools held by the agent | Order only | Cache key + version | Today's behaviour | Workspace-visible skills only | `skills-*`, new boost tests | **Inspected** · RT-3 |
| Workflows (`workflows/templates.ts`, blueprint workflows) | Approved capabilities | Registry `workflows` | Ranking | Existing publish and approval | Order and suggestions; nothing removed | On approval | Library order | Workspace id | `workflows.spec` | **Verified gap G-5** · UX-2 |
| Dashboard and suggested prompts (`dashboard.tsx`, `suggested-prompts.tsx`) | Active agents and capabilities | DB + registry | Filter and rank | Session | Prompts, empty states | Live | Neutral prompts | Workspace id | New E2E | **Verified gap G-11** · UX-1 |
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

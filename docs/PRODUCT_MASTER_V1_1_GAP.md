# Product Master V1.1: Gap Analysis Against the Current Code

Date: 29 November 2026. Baseline: commit `e3c9ae0` (Blueprint phases 0–3 complete).

V1.1 renumbers the roadmap. Mapping to work already delivered:

| V1.1 phase | Delivered by | Status |
|---|---|---|
| Phase 1: Platform Foundation | Blueprint phases 0–1 | Mostly done; gaps below (organization accounts, budget hierarchy) |
| Phase 2: Operational Platform | Blueprint phases 2–3 | Mostly done; gaps below (data export/deletion, integration limits) |
| Phase 3: Intelligence & Learning | Partly Blueprint phase 3 (evaluation, routing) | Main remaining work |
| Phase 4: Scale & Reliability | Not started | Agent versioning exists already |

Legend: ✅ present · 🟡 partial · ❌ missing.

## §3 Product structure / §5 Multi-tenant

| Requirement | State | Evidence / gap |
|---|---|---|
| Individual account + workspace | ✅ | `users`, `workspaces`, `workspace_members`; signup creates a workspace |
| Several workspaces per user | ✅ | `GET/POST /api/workspaces`, workspace switcher |
| Organization account owning several workspaces | ✅ | Migration `018`, `src/lib/organizations.ts`, Organization page. Owners/admins get workspace admin on the organization's workspaces through `getMembership` (never owner); members see the overview only; organization-level audit |
| RBAC per workspace | ✅ | owner / admin / member / viewer, enforced in `workspaceRoute` |
| Tenant isolation | ✅ | Cross-tenant test gate (Phase 0) |
| Teams inside a workspace | 🟡 | Departments exist (agents, office zones, supervisors) but are not a budget or permission boundary |
| Privacy and learning settings per workspace | 🟡 | Data classification, provider policy. No learning-consent settings |
| Data export and deletion | ✅ | Streamed NDJSON export (owner, secrets excluded, every table classified by test); owner-scheduled deletion with a 7-day grace period that stops work; retention settings (migration `019`, `src/lib/data-lifecycle.ts`) |
| Audit logs | ✅ | `audit_logs` on all sensitive actions |

## §6 Orchestration · §11 Human-in-the-loop

| Requirement | State | Evidence / gap |
|---|---|---|
| Task understanding, module choice, sequencing, context passing, aggregation | ✅ | Planner, engine, consolidation |
| Failure handling, retry, escalation | ✅ | Retries with backoff, `ask_human`, crash-safe resume |
| Model selection | ✅ | Router (Phase 3) |
| Output evaluation inside runs | ❌ | Outputs are not scored; evaluation only runs on a synthetic dataset |
| Observe / Prepare / Approve / Execute / Monitor | ✅ | Risk levels 1–4, hash-bound approvals, trace view |

## §7 Native integrations

| Layer | State | Evidence / gap |
|---|---|---|
| Connector catalog | ✅ | Integrations page |
| Authentication (OAuth + API keys) | ✅ | Google, Microsoft (OAuth, PKCE); HubSpot (API key) |
| Credential vault (encrypted) | ✅ | AES-256-GCM at rest with versioned keys and zero-downtime rotation (`docs/KEY_ROTATION.md`) |
| Gateway, permission mapping per agent | ✅ | Executor choke point, per-agent integration allow-list |
| Events and webhooks | 🟡 | Inbound workflow triggers. No provider push events (for example new email) |
| Health monitoring | ✅ | 6-hourly checks |
| Audit trail | ✅ | `tool_executions`, `audit_logs` |
| **Usage limits per integration** | ❌ | Only global API rate limits |
| Categories: project management, data and reporting | ❌ | Internal work items only; no Jira/Asana/Sheets connectors |

## §8 Learning

| Requirement | State | Evidence / gap |
|---|---|---|
| Memory | ✅ | Classified memory, approval for agent-proposed memories |
| Feedback collection (ratings, corrections on outputs) | ✅ | Rate a task result or a step; corrections recorded (migration `020`, `src/lib/learning.ts`) |
| Evaluation | 🟡 | Synthetic model evaluation only (Phase 3) |
| Learning from corrections, with approval | ✅ | A correction becomes a lesson in the agent's private memory, inert until approved in Memory (admins may apply immediately); inherits the step's classification |
| Pattern detection (repeated failures, frequent corrections) | 🟡 | Simple rules: low success rate, repeated negative ratings, pending lessons, failing tools (Analytics → Agent quality). No statistical learning |
| Central learning consent framework | ✅ | Owner-only, scoped, withdrawable, history kept; off by default. No central pipeline exists, so nothing is transmitted |

## §9 Token and resource management

| Requirement | State | Evidence / gap |
|---|---|---|
| Token, input/output, model-level cost tracking | ✅ | `usage_records` with provider and model |
| Task-level cost attribution | ✅ | Cost per completed task in analytics |
| Workspace daily limit | ✅ | `dailyCostLimitUsd`, per calendar day in the budget time zone |
| Monthly limits | ✅ | Workspace, department and agent (migration `017`, `src/lib/budgets.ts`) |
| Team (department) and agent budgets | ✅ | Daily and/or monthly; an agent is checked against its own, its department's and the workspace budget |
| Usage alerts (thresholds) | ✅ | Configurable 50–95%; recorded once per budget and period (audit log + `budget_alerts`); admin banner |
| Fallback policies, smart routing | ✅ | Phase 3 |
| Forecasting, throttling | ❌ | |

## §10 Security

| Control | State | Gap |
|---|---|---|
| Isolation, RBAC, OAuth scopes, audit, rate limits, prompt-injection wrapping, approvals | ✅ | |
| Encryption at rest | 🟡 | Provider-level plus app-level for credentials |
| Secret rotation | ✅ | Key ids in ciphertexts, previous keys for reading, automatic batched re-encryption, platform-admin status |
| Retention, export, deletion | ✅ | See §5 |
| Tool sandboxing | 🟡 | No arbitrary code execution tools; SSRF-guarded fetch |
| Backup and recovery | 🟡 | Relies on Neon point-in-time recovery; not documented or tested |
| Monitoring and incident response | 🟡 | System health and request logs; no tracing or alerting |

## Recommended order

Finish V1.1 Phase 1–2 gaps before starting Phase 3, because Phase 3 learning needs budgets and consent in place.

1. ~~**Resource hierarchy** (§9)~~: done. Settings → Budgets; `tests/budgets.test.ts`.
2. ~~**Organization accounts** (§5)~~: done. Organization page; `tests/organizations.test.ts`, `e2e/organizations.spec.ts`. Limitation: members are added by the email of an existing account (no organization invitation links yet).
3. ~~**Data export and deletion** (§5, §10)~~: done. Settings → Data & privacy; `tests/data-lifecycle.test.ts`, `e2e/data.spec.ts`. No import of an export yet; account (user) deletion is not covered.
4. ~~**V1.1 Phase 3, stage 1**~~: done. Task page feedback, Analytics → Agent quality, Settings → Data & privacy → Central learning; `tests/learning.test.ts`, `e2e/learning.spec.ts`. Not yet: quality scores feeding model routing or task assignment.
5. ~~**Secret rotation**~~: done. `docs/KEY_ROTATION.md`; `tests/key-rotation.test.ts`.

Deferred decisions from §15 (billing, brand, provider agreements, connector priority, central learning scope) are not assumed by any item above. Item 4 builds the consent mechanism only; it sends nothing to a central store until the scope is decided.

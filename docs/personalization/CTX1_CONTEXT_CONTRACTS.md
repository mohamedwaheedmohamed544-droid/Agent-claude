# CTX-1 — customer context contracts (specification for review, revision 2)

- **Status:** specification only. **Nothing here is implemented.** No runtime consumer reads customer context, and no flag stands in for the approvals below.
- **Revision 2** answers the fourth QA review (items 3, 4 and 7):
  - the proposed fields are reconciled with the exact COP V7.5 registry and classes;
  - the public COP contract is **not** expanded;
  - scheduled and background runs get an explicitly authorized, minimum-permission principal, never the owner's privileges by default;
  - the runtime dependency order is spelled out.
- **Sources quoted:** handover V2 §7.2 and Appendix A (COP V7.5) §5.2, §5.3, §5.6.1, §5.7.2, §5.7.3, §7, §11, §12. Verbatim copies of §6.5, §7, §11 and §12 are in `sources/`.

## 1. What the source already decides

Quoted from handover V2 §7.2:

> Phase 1 explicitly does **not** pass COP data to AI prompts. … A new business-function or profession field and propagation of onboarding answers into confirmed Facts need an approved extension; do not create an unapproved seventh key or fake provenance.

> Separate the existing company profile/blueprint recommendation mechanism, the COP foundation, and future runtime context consumers. Do not duplicate the customer profile store. A new downstream contract must address field eligibility, provenance, user vs workspace scope, read-time authorization, caching, prompt injection, minimization, updates and deletion. Approval to audit these consumers is not automatic approval to inject COP data into prompts.

Consequences for CTX-1:
1. Putting COP data into a prompt is a **Phase 2 extension**. It needs its own owner approval (**CTX-D1** below), on top of the COP PRs.
2. CTX-1 creates **no new store, no new read path and no new public COP field**.
3. Onboarding answers are **not** confirmed Facts. They do not become `confirmed` origin, and nothing is presented as confirmed without the Facts API (PR-1.5).

## 2. Reconciliation with the COP V7.5 registry

The COP V7.5 public contract consists of `CopResponseSchema`, `FIELD_REGISTRY` (one class per public leaf), `PUBLIC_PATH_MAP` (one source per leaf) and `INTERNAL_ONLY` (§5.6.1). The classes are listed in §5.2. CTX-1 **uses those paths as they are**:

| Earlier CTX-1 name (rev 1) | COP V7.5 public path | COP class (§5.2) | Disposition |
|---|---|---|---|
| `workspaceType` | `profile.workspaceContext` | A | **Use COP.** The value domain is `individual \| team \| company` (§3.5). ONB-2's `organization` maps to `company` only through the COP builder rules (D2). Until confirmed through Facts, the value is `unspecified` (§1). |
| `industry` | `profile.industry.key` | A | **Use COP.** Its domain is `INDUSTRIES` (D8). Aligning it with the ONB-2 taxonomy (19 industries + other, D-I1) is part of D8; not decided here. |
| `industryOther` | `profile.industry.detail` | B-text | **Use COP.** Admin and owner only (§5.3). Never shown to members, never sent to a prompt in Phase 1. |
| `functionsInUse` | `profile.functions` (key, status) | B | **Use COP.** The builder's sources are COP's (`PUBLIC_PATH_MAP`); CTX-1 does not add one. |
| `objectives` | `profile.objectives` | B | **Use COP.** |
| organization size | `profile.organizationSize` | B | **Use COP.** |
| departments, integrations | `profile.departments`, `profile.connectedIntegrations` | C | **Use COP.** Admin and owner only. |
| `activeCapabilities` | **none** | — | **Not added to COP.** It stays where it is today: `GET /api/workspace/capabilities` (workspace member, workspace-bound, `revision`), used only for UI relevance. Adding it to COP would be a new public leaf: it needs a `CopResponseSchema` change, a `FIELD_REGISTRY` class, a `PUBLIC_PATH_MAP` source, a `COP_SCHEMA_VERSION` bump with a `COP_VERSION_HISTORY` row (VC7), PM16 coverage and owner approval (**CTX-D2**). |
| `customRequirements` | **none** | — | **Not added to COP.** Stays in the onboarding answers, shown only on the admin review screen. Never interpreted while D-A1 live interpretation is off. A COP field would need CTX-D2. |
| `professionOther`, profession | **none** | — | **Not added to COP.** §7.2 names a profession field as needing an approved extension. It only shapes onboarding suggestions. A per-user value would also need a migration (C-USER). |

**Rule:** a field not in the COP V7.5 public contract is not served by COP, not projected by `projectCop` and not sent to any prompt. The PM16 test that PR-1.1 ships ("a new public field without a registry entry or map source fails") is the enforcement point. CTX-1 adds nothing to `FIELD_REGISTRY` in Phase 1.

## 3. C-USER: the person's preferences (outside COP)

| Field | Source (existing) | Scope | Notes |
|---|---|---|---|
| `locale` | `users.locale` | user | Already used for output language. Not a COP field; COP's `language` (A) is the workspace's. |
| approved user memory | Memory, `scope=user` | user | Already wrapped as untrusted in the planner and runtime. Unchanged. |
| profession | **Gap** | user | Needs a migration and an approval. Not in Phase 1. |

C-USER is not a context store. It names data that already exists, with its existing authorization (the user themself, in their own requests).

## 4. C-RT: runtime projection (Phase 2, after CTX-D1)

### 4.1 Content

- Only fields that `projectCop` returns for the **access kind of the effective principal** (§4.2). COP field classes decide; CTX-1 adds no per-field rule.
- **Minimization:** class A and B values only. B-text, C, D, E, F and OPS never go to a prompt, whatever the principal's kind, because they are free text, personal or operational.
- At most 150 tokens, wrapped as untrusted data, never placed in system instructions.
- Missing or `unspecified` context gives neutral behaviour.

### 4.2 Effective principal

COP's access kinds are `viewer`, `member`, `ws_admin`, `ws_owner` and `org_admin` (§5.7.2), all resolved with `getMembership()`. COP has **no kind for an agent, a schedule or a system job**. CTX-1 does not add one; it chooses which existing person's kind applies, then lowers it.

| Run | Effective principal | Kind used for projection |
|---|---|---|
| A person's request | That person, resolved by `getMembership()` at request time | Their kind |
| An agent step inside a person's request | That person | Their kind, capped by the agent's clearance (lower of the two) |
| **Scheduled or background run** | **The person who explicitly authorized the run**: the schedule's or trigger's `created_by`, recorded when they created it (today's behaviour in `schedules/store.ts` and `workflows/triggers.ts`). **Never the workspace owner by default, never inherited from another user.** | `min(their current kind, member)`, then capped by the agent's clearance. A background run therefore sees at most classes A and B. |
| System jobs (cron housekeeping, COP refresh, migrations) | none | **No customer context** |

Rules for unattended runs:
1. **Re-validated at every run.** `getMembership(created_by, workspace)` is called at run time. Null, or a role below member → no context, and the existing code (`startRun` in `src/lib/schedules/store.ts`) already pauses the schedule and audits `schedule.paused` (`creator_not_permitted`). Webhook triggers re-check `getMembership(created_by)` the same way. There is **no fallback** to the owner, an admin or the organization.
2. **No escalation.** A later promotion of the creator does not widen an existing schedule beyond `member`. A demotion narrows it at the next run.
3. **Org admins:** an `org_admin` kind never applies to an unattended run (it is capped to `member`, and P1-D24 governs the rest).
4. **Change of creator** (the creator leaves): the schedule stays paused. Resuming it under another person needs that person's explicit re-authorization, which records them as the new principal. **To build with CTX-1:** today re-enabling keeps the original `created_by`, so re-enabling alone never changes the principal.
5. **Audit:** each run records the principal id and the projected kind, not the values.

This replaces revision 1, which wrongly said scheduled runs would use the owner.

### 4.3 Cache

- Plan §9.2. The key includes: workspace, principal, kind, COP `version`, the response's `ETag`, `COP_SCHEMA_VERSION` and the CTX contract version.
- Request and task context are never cached.
- **Isolation:** the workspace id is in every query and every key.

## 5. Runtime dependency order

PR-1.1 alone is **not** enough. A runtime consumer may read context only when all of these hold, in order:

| # | Prerequisite | Why | Source |
|---|---|---|---|
| 1 | PR-1.1 decisions approved (D2, D2a, D10, D17, D21, D22, D26, D28) and PR-1.1 merged | Registry, classes, projector, tuple rules | `COP_DECISION_PACKAGE.md` §1; Appendix A §12 |
| 2 | PR-0.11 mechanism approved and merged, with BLK-15 evidence | Fail-closed migration guards before any COP migration | §6.5, §12 |
| 3 | PR-1.2 (migration 045) | The profile tables COP reads | §7 |
| 4 | PR-1.3, PR-1.3b, PR-1.4a, PR-1.4b, and their decisions (D3, D5, D14, D18, D19, D23, D25, D27, D29, D31) | Refresh, hooks, readiness; without them a stored profile can be stale or absent | §7, §11 |
| 5 | PR-1.5 (migration 047) and D8, D9, D15, D20, D30 | Facts. Without it every class A value is `unspecified` (§1), so runtime context would be empty or inferred, which §7.2 forbids | §7, §11 |
| 6 | BLK-8, 9, 10, 13, 14, 15, 16 evidence | Production prerequisites | handover V2 |
| 7 | **CTX-D1** approved: COP data may enter prompts (Phase 2) | §7.2: "Approval to audit these consumers is not automatic approval to inject COP data into prompts" | §7.2 |
| 8 | This specification approved (D-C1 detailed contracts) | — | register |

Only then: RT-1 planner → RT-2 agent runtime → RT-3 NSIP (D-R1).

**Enforcement in code when built:** the runtime context function returns the neutral (empty) context unless COP readiness (§6.3, D25) reports ready **and** the CTX-D1 approval switch is on. A missing prerequisite never produces partial context. The switch is not an approval; it only records one.

## 6. New owner decisions requested

| ID | Question | Options (recommended first) |
|---|---|---|
| **CTX-D1** | May COP data (classes A and B only) enter AI prompts in Phase 2, under §4? | (a) yes, after prerequisites 1–6; (b) not yet |
| **CTX-D2** | Should `activeCapabilities`, custom requirements or profession become COP fields? | (a) no, keep them outside COP (recommended; no contract change); (b) yes, as a versioned COP extension with a schema bump |
| **CTX-D3** | Principal model for unattended runs (§4.2) | (a) explicit creator, capped to `member`, re-validated each run, no fallback (recommended); (b) amend |

## 7. Tests required with the implementation

- Each COP path × each access kind, through `projectCop`; B-text, C and D never reach the prompt block.
- **Unattended runs:**
  - creator removed → no context, run refused;
  - creator demoted → narrower context at the next run;
  - creator promoted → still capped at `member`;
  - no owner fallback;
  - an org admin's kind is capped.
- A field outside the COP contract is never in the block (PM16-style failure).
- Cross-tenant isolation; prompt injection wrapped; cache invalidation on membership, ETag and schema-version changes.
- Prerequisite missing (not ready, or CTX-D1 off) → neutral context, never partial.

## 8. Lifecycle

- **Export and purge:** COP's (`data-lifecycle.ts` covers its tables when PR-1.2 lands). CTX-1 adds no table.
- **Audit:** COP's, plus the run-principal record in §4.2.

# Consolidated decision register (review QA-8)

- **Single source** for every decision affecting personalization and the COP foundation. Other documents refer here.
- **Last reconciled:** 2026-12-04 (updated after the owner's explicit approvals), against the handover V2 §7.1 overlay, the owner's messages in this session, and Appendix A (COP V7.5) §11.
- **Rule:** a decision the owner has explicitly approved is **not asked again**. An open decision is never assumed.

## A. Approved by the owner

| ID | Decision | Owner's source | Consequence in the code and plan |
|---|---|---|---|
| P1-D6 | Deny inherited org-admin Facts writes | Handover V2 §7.1 | `WRITE_POLICY` in PR-1.1 (implemented); enforced by routes in PR-1.5 (not started) |
| P1-D16 | Refresh status policy `failing > degraded > pending > ok`; class OPS, no error details | Handover §7.1 | Status function implemented in PR-1.1; served from PR-1.5 |
| P1-D24 | Option C: inherited org-admin view limited to A/B/BT/C/F/OPS; D/E excluded; F diffs filtered | Handover §7.1 | Implemented in PR-1.1 (`CLASS_POLICY`) |
| P1-D32 | Option C: environment isolation **and** fail-closed migration guards; release evidence still required | Handover §7.1 | PR-0.11 implemented (mechanism approved); environment evidence still open (BLK-16) |
| P1-D33 | Timing budgets, conditional on measured runtime validation | Handover §7.1 | COP PR-1.3 / 1.3b |
| P1-D34 | Fresh READ COMMITTED L3 re-authorization before mutation; R2 ∩ R3 projection | Handover §7.1 | COP PR-1.5; reused in plan §9.3 |
| P1-D35 | Reclaim-based lease fencing | Handover §7.1 | COP PR-1.3 / 1.3b |
| OWN-1 | Work in Claude's hosted workspace; onboarding remediation; approved personalization work; PR-0.0b | Handover V2 §1, §5, §7.3 | Done: 0.0a, 0.1, 0.0b, ONB-1 |
| OWN-2 | Push work as branches based on main; **no merge until the owner approves** | Owner, 2026-12-04 ("make it to branches through github ... not merged til i approved") | Branches `personalization/*`; no pull request opened, no merge |
| OWN-3 | One universal personalization architecture; no industry-specific remediation | Owner directive, 2026-12-04, §1, §4, §5 | UP-1, UP-2, UX-1, UX-2, coverage model, C-1 to C-4 |
| **D-P1** | **No irrelevant specialist agents or departments before approval; individuals don't need departments; no automatic destructive change to existing workspaces; changes go through controlled proposals that preserve customizations** | Owner directive §6 ("Do not automatically create irrelevant specialist agents or departments before approval"), §9 ("Do not assume that every individual requires departments"; "No automatic destructive changes to existing workspaces"; "generate a controlled change proposal") | **Approved in substance.** Implementation package WF-1 (next). Existing workspaces are changed only through an approved proposal that shows the change. |
| **D-P2** | **Sign-up supports individual and organizational workspaces, several business functions, optional integrations, and unknown or custom needs, without a fictitious organization** | Owner directive §3 ("An individual must be able to use the platform without creating a fictitious organization"), §6 | **Approved in substance.** Implementation package ONB-2. The exact wording of the questions is an implementation choice, reviewed in QA. |
| **D-C1 (principle)** | New attributes go into separate context contracts with one authoritative source each, **not** into the six-key COP Facts schema | Owner directive §7 | Plan §3 and §10. The detailed C-OPS, C-USER and C-RT specifications are reviewed by QA before implementation. |
| **D-P1 / D-P2 (explicit)** | Approved explicitly as recorded in this register | Owner, 2026-12-04 ("Approve D-P1 and D-P2 as recorded in the decision register") | WF-1 (in progress), ONB-2 |
| **D-C1 (explicit)** | Architectural principle approved; the detailed data and authorization contracts are subject to review | Owner, 2026-12-04 | CTX-1 specifications go to QA before implementation |
| **D-R1** | Runtime context order: **planner first, agent runtime second, NSIP third**, subject to the existing security and implementation prerequisites | Owner, 2026-12-04 | RT-1 → RT-2 → RT-3, each with the plan §9.2 cache contract and §9.3 authorization contracts |
| **D-A1** | Optional, bounded AI interpretation of custom requirements is supported; **live interpretation stays disabled by default** until its cost controls and security are validated | Owner, 2026-12-04 | UP-6: deterministic capture of custom needs now; the interpreter ships behind an off-by-default flag, mock-only in tests |
| **D-I1** | An **extensible taxonomy** of industries, professions, business functions and operational capabilities, including custom and unknown categories; no per-category application logic; personalization not limited to a predefined list | Owner, 2026-12-04 | ONB-2 taxonomy with custom entries; COP D8 alignment stays a COP decision |
| **P1-D2, D2a, D10, D17, D21, D22, D26, D28** | Approved **as originally defined in COP V7.5 §11** | Owner, "COP IMPLEMENTATION AUTHORIZATION" | PR-1.1 implemented (`personalization/cop-pr-1.1`, `docs/COP.md`) |
| **PR-0.11 mechanism** | Shared migration authorization guard; TypeScript build orchestrator; direct runner pre-connection validation; existing transactional and checksum semantics preserved; fail-closed environment validation. **Implementation and isolated testing only**: no production migration, no production deployment, no bypass of the environment-evidence requirements | Owner, same message | PR-0.11 on its own branch |
| D-C1 detailed review | Preserved: the detailed C-OPS, C-USER and C-RT contracts are still reviewed before implementation | Owner, same message | — |
| **MIG-D1 (option B)** | Runtime keeps the pooled `DATABASE_URL`; migrations use only `DATABASE_URL_UNPOOLED` (direct); the shared guard validates exactly that connection; build and direct invocations follow identical rules; per-file transactions and checksums preserved; production variables not changed automatically | Owner, "RESOLVE VERCEL GD8" | Implemented on `personalization/pr-0.11-migration-guard` |
| **P2 (Preview authorization)** | Explicitly authorized static Preview targets, bound to a dedicated role and an exact Git branch, created only from reviewed, sanitized operator evidence; `MIGRATE_ALLOW_NON_PRODUCTION` stays unset, so an authorized Preview builds through GD11 without migrating | Owner, same message | Entry for `personalization/cop-integration` **applied locally** (fingerprint `93d729f9a72e…`, role `nexus_preview_runner`), with approval **NEXUS-P2-CP-20261205-01**: control-plane credential evidence, explicitly **not** an executed authentication test. Not pushed or deployed; no migration. **2026-12-07 (stale-doc correction, not a new decision):** this same target's entry in `config/migration-targets.json` was later updated for the branch rename (`personalization/cop-integration` → `preview`) and the role-separation correction (`migrationRoles`/`runtimeRoles`), and now records approval reference `NEXUS-PREVIEW-BRANCH-20261207-02` for that updated form — see `P2_COP_INTEGRATION_EVIDENCE.md`. |
| **PV-D1** | Dynamic Preview verification: **deferred**; no Neon management API key in Preview builds | Owner, same message | Not implemented |
| UP-7 | Extend capabilities systematically by work pattern, function and role | Owner directive §4 ("Extend and reconcile … additional capabilities") and QA-18 | C-1 to C-4 done (existing roles only) |

## B. Open: needs an owner decision

D-R1, D-A1 and D-I1 were decided by the owner on 2026-12-04 (section A).

| ID | Question | Options (recommended first) | Blocks |
|---|---|---|---|
| **D-A1-ON** | Turn live AI interpretation of custom requirements on, once its cost and security tests pass | (a) on, at most 2,000 tokens per workspace per day; (b) keep off | Live interpretation only |
| **MERGE-n** | Merge each pushed branch into main | Per branch, after QA | Release |
| **CI-ON** | Allow the manual test workflow to run on GitHub (it must be on main to be dispatched) | (a) allow after merge; (b) keep local only | Remote CI evidence |

## C. Open COP decisions (Appendix A §11; not changed by this register)

The full package, with the **verbatim** definitions, recommendations, implications, dependencies and the PR-0.11 mechanism text, is in `COP_DECISION_PACKAGE.md`.

| Status | IDs |
|---|---|
| Approved (PR-1.1 set) | D2, D2a, D10, D17, D21, D22, D26, D28 |
| Open or awaiting approval | D3, D5, D8, D9, D14, D15, D18, D19, D20, D23, D25, D27, D29, D30, D31 |
| Optional | D12 |
| Deferred | D4 |
| Scope approval | PR-0.11 mechanism: **approved** for implementation and isolated testing only |

The first COP package (PR-1.1) needed D2, D2a, D10, D17, D21, D22, D26 and D28; all approved. This set is derived from the source and checked by `tests/cop-decision-package.test.ts`. Execution plans: `PR-1_1_EXECUTION.md`, `PR-0_11_EXECUTION.md` (neither started).

## D. Environment evidence (not decisions; needs production-side evidence)

BLK-8 (PostgreSQL version: **18**, per the owner's verified finding; local PostgreSQL 18 regression added), BLK-9 (cron headroom), BLK-10 (single primary), BLK-13 (`DATABASE_URL` in production builds), BLK-14 (test server of the production major version), BLK-15 (MG5/MG23 before PR-1.2), BLK-16 (Preview and Development isolated from production). None can be verified from this workspace.

## E. KM-3 classification propagation (2026-12-07 correction; revised 2026-12-07 QA round 2)

- **D-KM3-LEGACY — open, needs an owner decision (current code behavior is NOT an affirmed policy choice):**
  how should a conversation-history message with no `classification` in its `metadata` (every message inserted
  before this correction shipped — there is no way to know in hindsight what it actually discussed) be treated
  when folded into a later turn's classification?

  | Option | Behavior | Tradeoff |
  |---|---|---|
  | **(a) Current code default: treat as `internal`** | Uses the same `rank()` default already applied everywhere a classification is missing or unrecognized; additive only (can raise a turn's classification above its own fresh memory/attachments, never lower it) | **Risk:** a legacy message that actually discussed confidential or restricted material, simply never tagged (the classification system did not exist yet), is under-classified going forward — exactly the class of bug this correction exists to close, just for the *pre-correction* backlog instead of the live bug |
  | **(b) Conservative: treat as `restricted` (the highest level)** | An unclassified legacy message can only ever raise, never risk under-classifying, a later turn that quotes it back | **Cost:** likely raises many ordinary old conversations to the strictest level, which (i) can trigger `no_approved_provider` refusals for workspaces whose approved-provider policy doesn't cover `restricted`, and (ii) may route routine follow-ups through fewer, possibly costlier providers, for conversations that were never actually sensitive — a real, measurable UX and cost regression, not a free safety margin |
  | **(c) Backfill:** classify the historical backlog once, out of band (e.g. a one-time job that scores or flags old messages), then (a) applies only to genuinely new, unscored gaps | Removes the false binary between (a) and (b) | Needs its own scoping, cost and approach (heuristic? LLM-scored? manual?) — not attempted here, and itself needs owner approval before running against any real conversation data |

  **Not decided here.** This correction documents the current code behavior (option a) as what ships today,
  explicitly flagged as unreviewed rather than endorsed, pending this decision. **Recommended (2026-12-07 pre-push
  security correction): option (b), `restricted`** — the conservative choice, consistent with this codebase's
  general fail-closed posture elsewhere (the migration guard, the dedicated-preview resolver). **Still pending
  explicit owner approval; the code has NOT been changed to this default and remains option (a) until approved.**
- **Open, unresolved dependency — not addressed by this correction:** classification of **task/step
  instructions** derived from a plan (handed to agents via `createTaskFromPlan`) is a separate propagation path
  from the planner-call fix above, and remains unimplemented. It depends on **D-R1**'s runtime-context order
  (`RT-1` planner → `RT-2` agent runtime → `RT-3` NSIP, section A), which is approved in principle but whose
  implementation packages have not started. Until `RT-2` exists, an agent executing a task step derived from
  confidential or restricted planning context has no classification signal attached to that step's instruction
  text itself — only the ORIGINATING conversation's messages and the planner's own LLM call are classified by
  this correction. **RT-1, RT-2 and RT-3 all remain explicitly unresolved** — nothing in this round starts them.

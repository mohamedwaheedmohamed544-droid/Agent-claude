# Consolidated decision register (review QA-8)

- **Single source** for every decision affecting personalization and the COP foundation. Other documents refer here.
- **Last reconciled:** 2026-12-04, against the handover V2 §7.1 overlay, the owner's messages in this session, and Appendix A (COP V7.5) §11.
- **Rule:** a decision the owner has explicitly approved is **not asked again**. An open decision is never assumed.

## A. Approved by the owner

| ID | Decision | Owner's source | Consequence in the code and plan |
|---|---|---|---|
| P1-D6 | Deny inherited org-admin Facts writes | Handover V2 §7.1 | COP PR-1.5 (not implemented yet) |
| P1-D16 | Refresh status policy `failing > degraded > pending > ok`; class OPS, no error details | Handover §7.1 | COP PR-1.1 / 1.5 |
| P1-D24 | Option C: inherited org-admin view limited to A/B/BT/C/F/OPS; D/E excluded; F diffs filtered | Handover §7.1 | COP PR-1.1 |
| P1-D32 | Option C: environment isolation **and** fail-closed migration guards; release evidence still required | Handover §7.1 | PR-0.11 (its mechanism scope is still open, see C) |
| P1-D33 | Timing budgets, conditional on measured runtime validation | Handover §7.1 | COP PR-1.3 / 1.3b |
| P1-D34 | Fresh READ COMMITTED L3 re-authorization before mutation; R2 ∩ R3 projection | Handover §7.1 | COP PR-1.5; reused in plan §9.3 |
| P1-D35 | Reclaim-based lease fencing | Handover §7.1 | COP PR-1.3 / 1.3b |
| OWN-1 | Work in Claude's hosted workspace; onboarding remediation; approved personalization work; PR-0.0b | Handover V2 §1, §5, §7.3 | Done: 0.0a, 0.1, 0.0b, ONB-1 |
| OWN-2 | Push work as branches based on main; **no merge until the owner approves** | Owner, 2026-12-04 ("make it to branches through github ... not merged til i approved") | Branches `personalization/*`; no pull request opened, no merge |
| OWN-3 | One universal personalization architecture; no industry-specific remediation | Owner directive, 2026-12-04, §1, §4, §5 | UP-1, UP-2, UX-1, UX-2, coverage model, C-1 to C-4 |
| **D-P1** | **No irrelevant specialist agents or departments before approval; individuals don't need departments; no automatic destructive change to existing workspaces; changes go through controlled proposals that preserve customizations** | Owner directive §6 ("Do not automatically create irrelevant specialist agents or departments before approval"), §9 ("Do not assume that every individual requires departments"; "No automatic destructive changes to existing workspaces"; "generate a controlled change proposal") | **Approved in substance.** Implementation package WF-1 (next). Existing workspaces are changed only through an approved proposal that shows the change. |
| **D-P2** | **Sign-up supports individual and organizational workspaces, several business functions, optional integrations, and unknown or custom needs, without a fictitious organization** | Owner directive §3 ("An individual must be able to use the platform without creating a fictitious organization"), §6 | **Approved in substance.** Implementation package ONB-2. The exact wording of the questions is an implementation choice, reviewed in QA. |
| **D-C1 (principle)** | New attributes go into separate context contracts with one authoritative source each, **not** into the six-key COP Facts schema | Owner directive §7 | Plan §3 and §10. The detailed C-OPS, C-USER and C-RT specifications are reviewed by QA before implementation. |
| UP-7 | Extend capabilities systematically by work pattern, function and role | Owner directive §4 ("Extend and reconcile … additional capabilities") and QA-18 | C-1 to C-4 done (existing roles only) |

## B. Open: needs an owner decision

These are asked once, here.

| ID | Question | Options (recommended first) | Blocks |
|---|---|---|---|
| **D-R1** | May minimal, authorized customer context (plan §9: at most 150 tokens, per-path authorization §9.3, cache contract §9.2) be **added to AI prompts**, and which consumer goes first? Handover §7.2 says approving the audit doesn't approve prompt injection. | (a) planner first, then runtime, then NSIP ranking; (b) NSIP ranking only (no prompt change); (c) not yet | RT-1 to RT-3 |
| **D-A1** | Bounded AI interpretation of custom requirements at sign-up or in settings: allowed, and with what **cost cap**? | (a) off at sign-up, on in settings, at most 2,000 tokens per workspace per day, mock in tests; (b) off | UP-6 |
| **D-I1** | Additional industries in the sign-up list (construction, e-commerce and retail, financial services, healthcare administration, education). They become COP `industry` Fact values, so they must match COP D8. | (a) add now and align D8; (b) keep 6 until D8 | Part of ONB-2 |
| **MERGE-n** | Merge each pushed branch into main | Per branch, after QA | Release |
| **CI-ON** | Allow the manual test workflow to run on GitHub (it needs to be on main to be dispatched) | (a) allow after merge; (b) keep local only | Remote CI evidence |

## C. Open COP decisions (Appendix A §11; not changed by this register)

| Status | IDs |
|---|---|
| Open or awaiting approval | D2, D2a, D3, D5, D8, D9, D10, D14, D15, D17, D18, D19, D20, D21, D22, D23, D25, D26, D27, D28, D29, D30, D31 |
| Optional | D12 |
| Deferred | D4 |
| Scope approval | PR-0.11: the exact runner and build-wrapper mechanism (D32 C is approved; the mechanism is not) |

The first COP package (PR-1.1) needs D2, D2a, D10, D21, D22, D26 and D28.

## D. Environment evidence (not decisions; needs production-side evidence)

BLK-8 (PostgreSQL version), BLK-9 (cron headroom), BLK-10 (single primary), BLK-13 (`DATABASE_URL` in production builds), BLK-14 (test server of the production major version), BLK-15 (MG5/MG23 before PR-1.2), BLK-16 (Preview and Development isolated from production). None can be verified from this workspace.

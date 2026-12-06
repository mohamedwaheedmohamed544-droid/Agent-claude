# Capability coverage model (review finding 2)

**Update (second QA review, QA-18):** C-1 to C-4 are implemented. The registry has 16 capabilities; no role is unreachable and every demand signal is expressible (§3 is re-measured below).

The registry is extended along **needs**, not industries. Industries remain one relevance hint among several (§5 of the plan). This document defines what "covered" means, measures the current registry against it (computed from code on 2026-12-04, commit after `ce013eb`), and lists the gaps to fill.

## 1. Coverage axes

| Axis | Values | Source |
|---|---|---|
| **A. Workspace type** | individual, team, organization | `WORKSPACE_TYPES` (registry) |
| **B. Business function** | sales, marketing, delivery, operations, finance, hr, recruitment, customer_support, research, proposals<br>(*proposed:* legal & compliance, procurement & supply, IT & engineering, product, learning & development, administration for individuals) | `FUNCTIONS` |
| **C. Work pattern** (what the work *is*) | research, drafting, reporting, analysis, follow-up, coordination & scheduling, review & quality, communication with customers, data handling | engine triggers: `task:` / `research:` / `reporting:` / `followup:` |
| **D. Objective** | the 7 `OBJECTIVES` | `OBJECTIVES` |
| **E. Risk and approval** | maximum role risk 1–4 | derived from roles |

**A capability is the unit at the intersection:** one work pattern (or a small bundle of them) placed in a function, applicable to some workspace types, serving some objectives. Profession is a *user-level* lens over the same capabilities (contract C-USER), not a new capability set.

## 2. Coverage rules (enforced by tests where marked ✔)

1. Every capability has metadata, at least one role, and only known references. ✔ `capabilities-universal.test.ts`
2. Every role in the catalogue is reachable from at least one capability, **or** is a named, documented gap. ✔ `workspace-capabilities.test.ts` (`KNOWN_UNREACHABLE_ROLES`)
3. Every function has at least one capability placed in it by default or by industry placement. ✔ (computed below)
4. Every workspace type has at least 5 applicable capabilities, and **neutral suggestions exist for every workspace type**. ✔ (grid test)
5. Every objective is served by at least one capability. ✔ (computed below)
6. Every demand signal the engine understands is expressible by some capability, **or** is a named gap. (Computed below; to become a test with the next registry extension.)
7. A new need is added as data: a `HELP_AREAS` entry plus a `CAPABILITY_META` entry, plus a role or skill only if no existing one can do the work. Never as an industry template.

## 3. Current measurement

| Check | Before (UP-1) | Now (after C-1 to C-4) |
|---|---|---|
| Capabilities | 12 | **16** |
| Functions with a default capability | 9 of 10 (`recruitment` only by placement) | 9 of 10 (unchanged; client recruitment is placed by industry) |
| Applicable capabilities per workspace type | individual 10, team 12, organization 12 | individual 14, team 16, organization 16 |
| Objectives served | 7 of 7; three had a single capability | 7 of 7; only `customer_experience` still has one (support) |
| Unreachable roles | `marketing_strategist`, `quality_reviewer` | **none** (the test pins an empty list) |
| Demand signals no capability expresses | `task:document_review`, `task:data_entry`, `research:industry_news` | **none** |

## 4. Gap backlog (need-based, in priority order)

| # | Need (work pattern × function) | Capability | Existing roles that can staff it | New role needed? |
|---|---|---|---|---|
| C-1 | Review contracts and documents (review × any) | `document_review` | `quality_reviewer` | No — **Done**: `document_review` |
| C-2 | Strategy and positioning research (research × marketing) | `market_positioning` | `marketing_strategist` | No — **Done**: `market_positioning` |
| C-3 | Data entry and spreadsheet upkeep (data × operations) | `data_upkeep` | `data_analyst` (`task:data_entry`) | No — **Done**: `data_upkeep` |
| C-4 | Industry and regulatory watch (research × any) | `industry_watch` | `research_analyst` | No — **Done**: `industry_watch` |
| C-5 | Personal productivity for individuals (coordination × individual) | — | `executive_assistant` | **Dropped:** duplicates the existing `admin` capability, which already applies to individuals |
| C-6 | Learning and training content (drafting × learning & development) | `training_content` | `content_writer` / `hr_coordinator` (partial) | Possibly a learning designer role |
| C-7 | Procurement and supplier follow-up (follow-up × procurement) | `supplier_followup` | — | Yes |
| C-8 | IT and engineering support (communication × IT) | `it_helpdesk` | `support_specialist` (partial) | Possibly |
| C-9 | Compliance tracking (review × legal & compliance) | `compliance_tracking` | `quality_reviewer` (partial) | Possibly |

- **C-1 to C-4 are done** (package UP-7, under the owner's directive §4 and QA-18). They use only existing roles, are additive data with no schema change, and pass the parameterized tests unchanged.
- **C-6 to C-9 need new roles and therefore NSIP skill review.** They are proposed for owner prioritization.
- Each new capability must pass the existing parameterized tests unchanged.

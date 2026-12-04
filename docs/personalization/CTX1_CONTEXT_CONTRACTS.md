# CTX-1 — customer context contracts (specification for review)

- **Status:** specification only, submitted for the review that D-C1 requires.
- **Nothing here is implemented.** No runtime consumer reads customer context. No feature flag stands in for the approvals below (QA-9).

## 1. Principle: an extension of COP, not a second context system

- **COP V7.5 is the authority** for confirmed workspace facts (the six Facts keys), field classes (`CLASS_POLICY`), projection (`projectCop`), refresh, provenance and audit.
- The contracts below add **no store and no read path of their own**:
  - every field is registered in **COP's field registry** (PR-1.1, §5.6) with a COP class;
  - every field is read **only through `projectCop`** for the caller's kind, so the authorization boundary, whole-response validation and serialized re-check are COP's;
  - derived fields are computed from existing tables on read. **No migration.**
- **Consequence:** CTX-1 implementation and every runtime consumer (RT-1 → RT-2 → RT-3, decision D-R1) **depend on COP PR-1.1**. PR-1.1 needs D2, D2a, D10, D21, D22, D26 and D28 (`COP_DECISION_PACKAGE.md`). Confirmed-fact consumers also need PR-1.5.

## 2. C-OPS: workspace operating context

| Field | Source (authoritative) | Provenance | COP class (proposed) | Notes |
|---|---|---|---|---|
| `workspaceType` | Onboarding answer; COP Fact `workspaceContext` once confirmed | provided → confirmed | A (as COP) | Confirmed value wins; until confirmed, `unspecified` for runtime (D2) |
| `industry` | Onboarding answer; COP Fact `industry` once confirmed | provided → confirmed | A | The Fact domain must match the ONB-2 taxonomy (D8 + D-I1) |
| `functionsInUse` | `contextFromAnswers` (UP-8): answers + approved blueprint | provided / configured | B | Never inferred from free text |
| `objectives` | Answers | provided | B | — |
| `activeCapabilities` | `activeCapabilities` (agent `workforce` metadata, one source per agent) | configured | B | Relevance only |
| `customRequirements` | Answers (`otherChallenges`) | provided | C (admins) | Shown for review; never interpreted while D-A1 live interpretation is off |
| `industryOther`, `professionOther` | Answers | provided | C | Free text; kept as written |

## 3. C-USER: the person's preferences

| Field | Source | Scope | Notes |
|---|---|---|---|
| `locale` | `users.locale` (exists) | user | Output language |
| `preferences` | Memory, `scope=user`, approved (exists) | user | Already wrapped as untrusted in the planner and runtime |
| `profession` | **Gap:** today it is stored in the workspace's onboarding answers (the person who signed up). A per-user value needs a user-level field, which is a **migration** and needs its own approval. | user | Until then, profession only shapes onboarding suggestions, not runtime |

C-USER fields are visible only to the user themself, and only in requests they make.

## 4. C-RT: runtime projection (consumed by RT-1 to RT-3)

- **Content:** the minimal block for one step. COP-projected C-OPS fields for the **effective principal** (plan §9.3), plus the requesting user's C-USER, at most 150 tokens, wrapped as untrusted data, never in system instructions.
- **Principal:**
  - user request: the member;
  - agent step: the member's authorization intersected with the agent's clearance;
  - scheduled or background run: the owner, re-validated at every run;
  - system jobs: none.
- **Cache:** plan §9.2. The key includes identity, the authorization snapshot, source revisions and the contract version. Request and task context are never cached.
- **Isolation:** workspace id in every query and key. Tests cover isolation and revocation.

## 5. Lifecycle

- **Export and purge:** all sources are existing tables already covered by `data-lifecycle.ts`. No new table.
- **Changes:** answers saved, blueprint applied, agent changed or COP refresh each bump the source revision (part of the cache key).
- **Audit:** COP's.

## 6. Tests required with the implementation

- Each field × each caller kind (allowed and denied), through `projectCop`.
- Unknown field → whole-response failure (COP §5.6).
- Cross-tenant: no context from another workspace.
- Prompt injection: context is wrapped and cannot alter instructions.
- Cache key: membership change and revision change each invalidate.
- Missing context gives neutral behaviour.

## 7. Sequence

1. Review this specification (D-C1).
2. COP PR-1.1, after the decision package is approved.
3. CTX-1 implementation as registry entries.
4. RT-1 planner.
5. RT-2 runtime.
6. RT-3 NSIP.

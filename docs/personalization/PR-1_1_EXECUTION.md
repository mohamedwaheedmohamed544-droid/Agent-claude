# PR-1.1 execution plan (prepared, **not started**)

- **Starts only after** the owner explicitly approves the PR-1.1 decisions in `COP_DECISION_PACKAGE.md` §1: **P1-D2, D2a, D10, D17, D21, D22, D26, D28**. P1-D16 and P1-D24 (option C) are already approved. No flag or default stands in for an approval.
- **No migration.** PR-1.1 is pure code (Appendix A §12: "n/a (pure code)"). It can therefore be pushed as a branch under OWN-2 once approved. It is **not** merged without the owner's approval.
- **COP V7.5 is followed as written.** Where this plan and the source differ, the source wins.

## 1. Scope (verbatim, Appendix A §7)

> Types and origins; §1 and §2 rules; `buildCop` (accepts an optional `facts` input, empty until 1.5); `hashCop`; `diffCop`; `classifyTuple` and `copTupleClassSql` (§4.1a); `COP_VERSION_HISTORY`; strict zod schemas, `FIELD_REGISTRY` and the generic fail-closed `projectCop` (§5.6); Facts value schemas (§3.5, pure); `PUBLIC_PATH_MAP`, `INTERNAL_ONLY` and `CLASS_POLICY` (§5.6, §5.7); the kind mapping from `AccessContext` (pure); `isUserConfirmed` (§2); `isReadableByRunning` and the P_inputs/P_build contracts (§4.1b); the status function (§5.3a); the `COP_SCHEMA_MANIFEST` structure (§6.3); `docs/COP.md`

Out of scope: routes, tables, refresh, hooks, Facts API, any prompt use (§7.2), any CTX-1 field (CTX-1 adds none, `CTX1_CONTEXT_CONTRACTS.md` §2).

## 2. Files

| File | Content |
|---|---|
| `src/lib/intelligence/cop/types.ts` | Types and origins |
| `src/lib/intelligence/cop/build.ts` | `buildCop`, §1/§2 rules, `isUserConfirmed` |
| `src/lib/intelligence/cop/hash.ts` | `hashCop`, `diffCop` |
| `src/lib/intelligence/cop/version.ts` | `classifyTuple`, `copTupleClassSql`, `COP_VERSION_HISTORY`, `isReadableByRunning`, P_inputs/P_build |
| `src/lib/intelligence/cop/schema.ts` | `CopProfileSchema`, `CopResponseSchema`, `CopVersionsResponseSchema`, Facts value schemas |
| `src/lib/intelligence/cop/fields.ts` | `FIELD_REGISTRY`, `PUBLIC_PATH_MAP`, `INTERNAL_ONLY`, path grammar |
| `src/lib/intelligence/cop/policy.ts` | `CLASS_POLICY` (org_admin column = P1-D24 option C), kind mapping from `AccessContext` |
| `src/lib/intelligence/cop/project.ts` | `projectCop` (fail-closed, serialized re-check) |
| `src/lib/intelligence/cop/status.ts` | Status function (P1-D16) |
| `src/lib/intelligence/cop/manifest.ts` | `COP_SCHEMA_MANIFEST` structure only |
| `docs/COP.md` | Contract documentation |
| `tests/cop/*.test.ts` | §4 below |

**Not touched:** `src/lib/auth/session.ts`, billing, NSIP, migrations, any route.

## 3. Gates (Appendix A §8.13 and the standing restrictions)

1. `tsc --noEmit`; ESLint 0 errors on changed files.
2. Full unit suite with the PR's new tests, 0 failures (the source baseline was 594; this branch is at 1,330+).
3. `tests/skills-acceptance.test.ts` 22/22.
4. E2E is not required by §8.13 for 1.1 (no routes). It is run anyway, all projects.
5. No file under `migrations/` changes (checked by `git diff --stat`).

## 4. Tests that ship with PR-1.1 (IDs from Appendix A §8)

| Section | IDs | Note |
|---|---|---|
| §8.1 Registry and projection | PM1–PM7, PM9–PM16 | PM8 is PR-1.5. PM16 is the "new public field" guard. |
| §8.4 Version compatibility | VC7, VC10 | The rest are PR-1.3. |
| §8.17 Authorization matrix | pure-policy part | Expected leaf sets computed from `CLASS_POLICY`; routes in PR-1.5. |
| §8.20 Provenance semantics | G1–G3 | No confirmation without a Facts row. |
| §8.22 Reading NEWER profiles | readability function | Paths and queue are PR-1.3. |

## 5. Acceptance

- Every test in §4 passes; the gates in §3 pass.
- The class matrix §5.3 is reproduced from `CLASS_POLICY` by a test, not by hand.
- No COP data reaches any prompt; no existing behaviour changes (COP has no caller yet).

## 6. Branch plan

1. Branch `personalization/cop-pr-1.1` from the latest approved base.
2. One code commit, one docs commit.
3. Full regression; push the branch; **no pull request, no merge** until the owner approves.

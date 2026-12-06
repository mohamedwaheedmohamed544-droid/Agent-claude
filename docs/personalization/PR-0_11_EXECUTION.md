# PR-0.11 execution (implemented on `personalization/pr-0.11-migration-guard`)

- **P1-D32 option C is approved.** The **mechanism is not**: Appendix A §12 marks PR-0.11 "exact shared runner/provenance mechanism needs scope approval", and UR10 is open ("Proposed minimal runner change needs explicit PR-0.11 scope approval; DP12/DP14 must execute").
- **Mechanism approved** by the owner ("COP IMPLEMENTATION AUTHORIZATION") for implementation and isolated testing only. Operator documentation: `docs/DEPLOYMENT_MIGRATIONS.md`.
- PR-0.11 must merge **before PR-1.2** (§7). PR-0.11 itself carries **no migration**; it changes how migrations may run.
- **Cannot be completed from this workspace:** DP6, DP7, DP13 and DP15 are manual external checks (Vercel and Neon evidence). A-29 (trust of `VERCEL_GIT_COMMIT_REF`) and BLK-16/BLK-17 stay open until that evidence exists. This plan delivers the code and the in-repo tests only.

## 1. Scope (Appendix A §7 and §6.5)

> **Conditional PR-0.11** (only if P1-D32 = B or C): the migration environment guard, build orchestrator, minimal direct-runner preconnection check and deployment documentation (§6.5), subject to separate scope approval. It must merge **before** PR-1.2.

Requirements P-1 to P-5 and decision table GD1–GD11 are in `sources/COP_V7_5_SECTION_6_5.md`, verbatim.

## 2. Files (proposed)

| File | Content |
|---|---|
| `scripts/migration-guard.ts` | Pure policy: GD1–GD11, exit codes 0 / 78 / 1; common validation first; no DB connection |
| `scripts/vercel-build.ts` | Build orchestrator: guard → runner (require exit 0) → `next build`; 78 → build only where permitted; any other code, signal or spawn error → fail |
| `scripts/migrate.ts` | **One added call** to the guard before any connection (direct invocation and `npm run db:migrate`). Per-file transaction and checksum behaviour unchanged. |
| `package.json` | `vercel-build` → `tsx scripts/vercel-build.ts` (replaces `MIGRATE_OPTIONAL=1 … && next build`) |
| `config/migration-targets.json` | Verified target identities (fingerprints). Production is empty: Production fails closed until DP13 evidence is recorded |
| `tests/db-reset-guard.ts` | The test harness runs the runner with an explicit local/CI context and opt-in |
| `docs/DEPLOYMENT_MIGRATIONS.md` | Operator documentation and the evidence checklist (DP6, DP7, DP13, DP15) |
| `tests/migration-guard.test.ts`, `tests/vercel-build.test.ts` | DP1–DP5, DP8–DP12, DP14 |

Target identities are non-secret fingerprints (SHA-256 of normalized host, port, database). The exact configuration format is part of the scope approval.

## 3. Tests (Appendix A §8.26)

| ID | Kind | Here? |
|---|---|---|
| DP1 (GD1–GD11), DP2, DP5, DP8, DP9, DP10, DP11 | Unit | Yes |
| DP3, DP4, DP12, DP14 | Integration against the local disposable databases (a test database marked as production) | Yes |
| DP6, DP7, DP13, DP15 | Manual external | **No**: needs production-side evidence |

## 4. Gates

- Same as PR-1.1 §3, plus E2E (it touches the build path).
- `npm run build` and the orchestrator run locally in every non-production context.
- The branch is pushed only after DP1–DP5, DP8–DP12 and DP14 pass. It carries no migration file.

## 5. Branch plan

`personalization/pr-0.11-migration-guard` from the latest approved base; push after approval and green tests; **no pull request, no merge** until the owner approves.

# LOCAL_PROGRESS

"Local" means Claude Code's hosted checkout (`/home/user/agent-claude`), not the owner's computer.

- **Updated:** 2026-12-05 (Vercel/Neon compatibility checkpoint).
- **Common development branch:** `personalization/cop-integration` (accepted checkpoint `567918a`). Each package keeps its own branch and history; the integration branch merges them with `--no-ff`. `personalization/hosted-integration` stays at the earlier reviewed checkpoint `2aa8b36`.
- **No merge to main, no pull request, no deployment, no migration file in any branch.**
- **Packages** (one branch each; the integration branch contains all of them):

| Package | Branch | Code commit | Full regression |
|---|---|---|---|
| WF-1 dynamic workforce | `personalization/wf-1-dynamic-workforce` | `d70ceb2` | unit 1,060 · E2E 81 · scale 5 · self-test 23 |
| ONB-2 + UP-8 universal onboarding, one context | `personalization/onb-2-universal-onboarding` | `b16092c` | unit 1,309 · E2E 84 · scale 5 · self-test 23 |
| UP-4 controlled workforce evolution | `personalization/up-4-workforce-evolution` | `ca55d9e` | unit 1,313 · E2E 84 · scale 5 · self-test 23 |
| Third QA review fixes (QA-19 to QA-24) | `personalization/qa3-workforce-safety` | `2688213` | unit 1,322 · E2E 84 · scale 5 · self-test 23 |
| Fourth QA review: workforce lock, atomic department removal, COP reconciliation | `personalization/qa4-cop-transition` | `b8bd3a1` | unit 1,340 · E2E 84 · scale 5 · self-test 23 |
| COP PR-1.1 (pure model, registry, projector) | `personalization/cop-pr-1.1` | `6b9b892` | unit 1,530 · skills 22 · E2E 84 · scale 5 |
| Workforce lock: Neon/Vercel validation and pooler-safe lock | `personalization/workforce-lock-pooler` | `2bdd051` | unit 1,352 · E2E 84 · scale 5 · lock 12/12 |
| PR-0.11 migration authorization guard | `personalization/pr-0.11-migration-guard` | `a301412` | unit 1,430 · E2E 84 · scale 5 · self-test 23 |
| **COP development integration** (the three packages + checkpoint follow-ups, merged with --no-ff) | `personalization/cop-integration` | `15c204c` | unit 1,651 · skills 22 · E2E 84 (re-run; 1 flake) · scale 5 · self-test 23 |

- **Decisions:** `DECISION_REGISTER.md`. Open for the owner: the PR-1.2 to PR-1.5 decisions (`COP_DECISION_PACKAGE.md`), MIG-D1 option B (prepared), PV-D1 (dynamic Preview verification, not implemented), and the operator actions O-1 to O-7 (`PREVIEW_DATABASE_AUTHORIZATION.md` §5).
- **Implemented and on branches:**
  - COP PR-1.1;
  - PR-0.11 migration guard, with: direct-endpoint rule, bounded lock wait, MIG-D1 option B (awaiting approval), Git-bound static Preview targets;
  - workforce lock with one commit for the lock and every write under it;
  - test run lock and the `admin-skills` race fix.
- **Blocked:**
  - **PR-1.2 and every migration-bearing PR:** until their decisions are answered **and** BLK-16 (Preview isolation, credentials, copied data) is verified by the operator. Every Preview build fails at GD8 today; that is intended.
  - **Runtime personalization (CTX-1, RT-1 to RT-3):** the full chain in `CTX1_CONTEXT_CONTRACTS.md` §5.
- **Next, in order:**
  1. owner decisions on MIG-D1 B and the PR-1.2 group;
  2. operator evidence (`OPERATOR_ISOLATION_CHECKLIST.md`);
  3. PR-1.2;
  4. PR-1.3 to PR-1.5;
  5. CTX-1;
  6. RT-1, RT-2, RT-3;
  7. UX and 3D office;
  8. continuous adaptation;
  9. final acceptance.
- **Environment:**
  - local PostgreSQL 16.15 + pgvector 0.6.0 (the default suites);
  - **PostgreSQL 18 + pgvector** in Docker (`scripts/test-db/pg18-docker.sh`), matching Neon's major version;
  - Node 22.23.5, mock LLM. No production access.

## Reproduce

```bash
sudo -u postgres bash scripts/test-db/provision-selftest.sh     # refusal cases, throwaway names
sudo -u postgres bash scripts/test-db/provision-local.sh        # disposable databases with provenance
npm ci
export NEXUS_ALLOW_TEST_DB_RESET=1
npx vitest run
npm run build && npx playwright test --trace off
TEST_DATABASE_URL=postgres://nexus_test_runner@127.0.0.1:5432/nexus_scale_test npx vitest run --config vitest.scale.config.mts
```

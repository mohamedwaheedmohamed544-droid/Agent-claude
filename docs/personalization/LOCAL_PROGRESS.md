# LOCAL_PROGRESS

"Local" means Claude Code's hosted checkout (`/home/user/agent-claude`), not the owner's computer.

- **Updated:** 2026-12-05.
- **Branch:** `personalization/hosted-integration`. Base: `main` `b55a1b2`. **No merge, no pull request, no deployment, no migrations.**
- **Packages delivered in this round** (each on its own pushed branch, each stacked on the previous):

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

- **Decisions:** `DECISION_REGISTER.md`. Approved: D-P1, D-P2, D-C1 (principle; contracts subject to review), D-R1 (planner → runtime → NSIP), D-A1 (live interpretation off by default), D-I1.
- **Blocked:**
  - the COP foundation (D2, D2a, D10, D17, D21, D22, D26, D28 for PR-1.1; PR-0.11 mechanism scope). Not treated as approved. Execution plans are ready: `PR-1_1_EXECUTION.md`, `PR-0_11_EXECUTION.md`.
  - runtime personalization: the full chain in `CTX1_CONTEXT_CONTRACTS.md` §5, including the new CTX-D1 (COP data in prompts, Phase 2).
- **Next, in order:**
  1. Owner decisions on the PR-1.1 set and the PR-0.11 mechanism; then PR-1.1 (pure code, no migration). CTX-1 revision 2 is ready for review. RT-1 waits for the whole prerequisite chain, not PR-1.1 alone. No flag stands in for that.
  2. RT-1 after PR-1.1;
  3. RT-2, RT-3;
  4. UX and 3D office;
  5. continuous adaptation;
  6. final acceptance.
- **Environment:** local PostgreSQL 16.15 + pgvector 0.6.0, Node 22.23.5, mock LLM. No production access.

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

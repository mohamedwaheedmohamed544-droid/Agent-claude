# LOCAL_PROGRESS

"Local" means Claude Code's hosted checkout (`/home/user/agent-claude`), not the owner's computer.

- **Updated (Riyadh):** 2026-12-04, about 17:10.
- **Branch:** `personalization/hosted-integration`. Base: `main` `b55a1b2`. **No merge, no pull request, no deployment.**
- **Pushed branches** (owner approval OWN-2; the repository is public, and Vercel may build previews; no branch contains a migration):
  - `pr-0.0b-safe-test-infrastructure` → `onb-1-onboarding-relevance` → `up-1-capability-registry` → `up-1-review-fixes` → `up-1-qa2-fixes`;
  - `hosted-integration` = the latest of these.
- **Latest code commit:** `6ddffd7` (second QA review fixes). **Full regression passed:**
  - provisioning self-test 23/23;
  - unit 75 files, 1,036 tests;
  - build OK;
  - E2E 80/80, all projects;
  - scale 5/5.
  - Details: `PERSONALIZATION_TEST_REPORT.md` run #17.
- **Done so far:**
  - 0.0a, 0.1, 0.0b;
  - ONB-1;
  - UP-1 (registry, resolver, universal tests), UP-2;
  - UX-1 (prompts), UX-2 (templates);
  - coverage C-1 to C-4;
  - agent capability resolution with validated metadata;
  - the refresh contract;
  - provenance-based provisioning;
  - the CI draft (manual-only).
- **Decisions:** `DECISION_REGISTER.md`. D-P1, D-P2 and the D-C1 principle are approved by the owner's directive. Still open:
  - D-R1, D-A1, D-I1;
  - merges and remote CI;
  - COP D2, D2a, D10, D21, D22, D26, D28 (and the rest of Appendix A §11);
  - PR-0.11 scope.
- **Next, in order** (`UNIVERSAL_PERSONALIZATION_PLAN.md` §16a):
  1. WF-1 (no generic starter team; departments from proposals);
  2. ONB-2 (workspace type, teams, optional email; individuals without a company);
  3. UP-4 (change proposals);
  4. COP once its decisions are approved.
- **Environment:** local PostgreSQL 16.15 + pgvector 0.6.0, Node 22.23.5, mock LLM. The app runs on port 3000 inside the workspace only (no verified public preview).
- **Remote publication:** branches only, as listed above.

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

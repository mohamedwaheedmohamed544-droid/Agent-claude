import { E2E_TEST_DATABASES, resetAndMigrate } from "../tests/db-reset-guard";

/** Resets and migrates the disposable e2e database. Runs before `next start` (Playwright starts webServer before globalSetup). */
resetAndMigrate(process.env.E2E_DATABASE_URL ?? "postgres://nexus_test_runner@127.0.0.1:5432/nexus_e2e", E2E_TEST_DATABASES)
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

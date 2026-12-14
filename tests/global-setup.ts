import { resetAndMigrate, UNIT_TEST_DATABASES } from "./db-reset-guard";

/** Resets the disposable unit-test database and applies all migrations. Every check lives in db-reset-guard.ts. */
export default async function setup() {
  await resetAndMigrate(process.env.TEST_DATABASE_URL ?? "postgres://nexus_test_runner@127.0.0.1:5432/nexus_test", UNIT_TEST_DATABASES);
}

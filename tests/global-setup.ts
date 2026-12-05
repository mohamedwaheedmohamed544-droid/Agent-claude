import { acquireRunLock, resetAndMigrate, UNIT_TEST_DATABASES } from "./db-reset-guard";

/**
 * Resets the disposable unit-test database and applies all migrations. Every check lives in db-reset-guard.ts.
 * Holds the database's run lock for the whole run, so a second concurrent run refuses instead of resetting under it.
 */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgres://nexus_test_runner@127.0.0.1:5432/nexus_test";
  const release = acquireRunLock(new URL(url).pathname.slice(1));
  try {
    await resetAndMigrate(url, UNIT_TEST_DATABASES);
  } catch (e) {
    release();
    throw e;
  }
  return release; // teardown
}

import { acquireRunLock, resetAndMigrate, SCALE_TEST_DATABASES } from "./db-reset-guard";

/** Resets the disposable scale-test database (10,000 seeded skills) and applies all migrations. Holds its run lock. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgres://nexus_test_runner@127.0.0.1:5432/nexus_scale_test";
  const release = acquireRunLock(new URL(url).pathname.slice(1));
  try {
    await resetAndMigrate(url, SCALE_TEST_DATABASES);
  } catch (e) {
    release();
    throw e;
  }
  return release;
}

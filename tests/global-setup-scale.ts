import { resetAndMigrate, SCALE_TEST_DATABASES } from "./db-reset-guard";

/** Resets the disposable scale-test database (10,000 seeded skills) and applies all migrations. */
export default async function setup() {
  await resetAndMigrate(process.env.TEST_DATABASE_URL ?? "postgres://nexus_test_runner@127.0.0.1:5432/nexus_scale_test", SCALE_TEST_DATABASES);
}

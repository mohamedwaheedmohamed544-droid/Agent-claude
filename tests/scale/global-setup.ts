import { resetAndMigrate, SCALE_TEST_DATABASES } from "../db-reset-guard";

/** Refuse to seed the ordinary unit-test database when the scale URL is missing. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("The scale suite requires an explicit disposable TEST_DATABASE_URL");
  await resetAndMigrate(url, SCALE_TEST_DATABASES);
}

import assert from "node:assert/strict";
import test from "node:test";
import { checkMigrationAuthorization } from "../scripts/migration-guard";
import { preConnectionCheck } from "../src/lib/db-identity";

test("PR 46 preview allows only the assigned branch, database and operation-specific role", () => {
  const context = { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "codex/release-2-assistant-preview" };
  const url = (role: string) => `postgresql://${role}@ep-icy-truth-bngsk1jc.c-10.us-east-2.aws.neon.tech/nexus_r2_preview?sslmode=verify-full`;
  const owner = url("nexus_preview_owner");
  const runtime = url("nexus_r2_preview_runtime");
  const migration = { ...context, DATABASE_URL_UNPOOLED: owner, MIGRATE_ALLOW_NON_PRODUCTION: "1" };
  const app = { ...context, DATABASE_URL: runtime };
  assert.equal(checkMigrationAuthorization("direct", migration).code, 0);
  assert.equal(checkMigrationAuthorization("direct", { ...migration, DATABASE_URL_UNPOOLED: runtime }).code, 1);
  assert.equal(checkMigrationAuthorization("direct", migration, "destructive").code, 1);
  assert.equal(checkMigrationAuthorization("build", app).code, 78);
  assert.equal(preConnectionCheck(app).context, "preview");
  for (const override of [
    { DATABASE_URL: owner }, { DATABASE_URL: runtime.replace("/nexus_r2_preview", "/wrong") },
    { VERCEL_ENV: "production" }, { VERCEL_ENV: "development" },
    { VERCEL_GIT_COMMIT_REF: "main" }, { VERCEL_GIT_COMMIT_REF: "" },
  ]) assert.throws(() => preConnectionCheck({ ...app, ...override }));
});

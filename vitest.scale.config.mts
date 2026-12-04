import { defineConfig } from "vitest/config";
import path from "node:path";

/**
 * Scale checks (NSIP phase 9). Not part of `npm test`: they seed 10,000 skills, so they run against their own database:
 *   NEXUS_ALLOW_TEST_DB_RESET=1 TEST_DATABASE_URL=postgres://nexus_test_runner@127.0.0.1:5432/nexus_scale_test npx vitest run --config vitest.scale.config.mts
 */
export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    include: ["tests/scale/**/*.test.ts"],
    globalSetup: ["tests/global-setup-scale.ts"],
    setupFiles: ["tests/setup-env.ts"],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    fileParallelism: false,
    pool: "forks",
  },
});

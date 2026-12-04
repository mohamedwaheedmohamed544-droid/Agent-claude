import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests run against a production build (`next start`) backed by a dedicated
 * Postgres database and the deterministic mock LLM. Build first: `npm run build`.
 */
const PORT = Number(process.env.E2E_PORT ?? 3100);
const DB = process.env.E2E_DATABASE_URL ?? "postgres://nexus_test_runner@127.0.0.1:5432/nexus_e2e";

export default defineConfig({
  testDir: "e2e",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: `http://localhost:${PORT}`, trace: "off", screenshot: "only-on-failure" },
  projects: [
    { name: "api", testMatch: /api\.spec\.ts/ },
    { name: "skills-hidden", testMatch: /skills-hidden\.spec\.ts/ },
    { name: "tenancy", testMatch: /tenancy\.spec\.ts/ },
    { name: "hardening", testMatch: /hardening\.spec\.ts/ },
    { name: "admin-panel", testMatch: /admin-panel\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "billing", testMatch: /\/billing\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "customer-billing", testMatch: /customer-billing\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "admin-skills", testMatch: /admin-skills\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "mfa", testMatch: /mfa\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "organizations", testMatch: /organizations\.spec\.ts/, use: { ...devices["Desktop Chrome"] } },
    { name: "data", testMatch: /data\.spec\.ts/, use: { ...devices["Desktop Chrome"] } },
    { name: "learning", testMatch: /learning\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "workflows", testMatch: /workflows\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "onboarding-universal", testMatch: /onboarding-universal\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "onboarding-relevance", testMatch: /onboarding-relevance\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "onboarding", testMatch: /onboarding\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "desktop", testMatch: /ui\.spec\.ts/, use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", testMatch: /mobile\.spec\.ts/, use: { ...devices["Pixel 7"] } },
    { name: "responsive", testMatch: /responsive\.spec\.ts/, use: { ...devices["Desktop Chrome"] } },
    { name: "agents", testMatch: /agents\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "office", testMatch: /office\.spec\.ts/, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
  ],
  webServer: {
    command: `npx tsx e2e/prepare-db.ts && npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      DATABASE_URL: DB,
      E2E_DATABASE_URL: DB,
      NEXUS_LLM_PROVIDER: "mock",
      NEXUS_ALLOW_MOCK: "1",
      ANTHROPIC_MODEL: "mock-model",
      NEXUS_MODEL_CAPABILITIES: JSON.stringify({ "mock-model": { tools: true, structured: true } }),
      NEXUS_ENCRYPTION_KEY: "e2e-only-key-not-for-production",
      CRON_SECRET: "e2e-cron-secret",
      NEXUS_TASK_BUDGET_MS: "60000",
      NEXUS_RATE_LIMIT_SCALE: "50",
      NEXUS_MOCK_DELAY_MS: "900",
      // The owner-only admin panel at /admin-panel.
      ADMIN_PANEL_USERNAME: "e2e-owner",
      ADMIN_PANEL_PASSWORD: "e2e-admin-password-2026",
      ADMIN_PANEL_SETUP_CODE: "e2e-owner-setup-code-2026",
    },
  },
});

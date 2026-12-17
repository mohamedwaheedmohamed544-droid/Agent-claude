// Tests run against a dedicated database with the deterministic mock LLM. Never point this at production.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://nexus_test_runner@127.0.0.1:5432/nexus_test";
// The runtime database-identity check (src/lib/db-identity.ts) requires an explicit, unambiguous context off
// Vercel — the same convention the migration guard (scripts/migration-guard.ts) already uses, so there is one
// context concept, not two. MIGRATE_ALLOW_NON_PRODUCTION is the migration guard's own, separate opt-in for
// applying migrations and is intentionally not set here; ordinary test queries do not need it.
process.env.MIGRATION_CONTEXT = process.env.CI ? "ci" : "local";
process.env.NEXUS_LLM_PROVIDER = "mock";
process.env.NEXUS_DISABLE_KICK = "1";
process.env.NEXUS_ENCRYPTION_KEY = process.env.NEXUS_ENCRYPTION_KEY ?? "test-only-encryption-key-not-for-production";
process.env.ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL ?? "mock-model";
// The mock LLM implements tool calls and structured output; declare it so capability-aware routing can use it.
process.env.NEXUS_MODEL_CAPABILITIES = process.env.NEXUS_MODEL_CAPABILITIES ?? JSON.stringify({ "mock-model": { tools: true, structured: true } });

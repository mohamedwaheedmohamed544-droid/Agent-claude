-- 021: Self-optimizing runtime (Product Master V1.1 §8.3 stages 2–3, §9 smart routing / cost per task).
-- The runtime learns from its own executions: every agent step's outcome is an observation (tier used, success,
-- cost); the policy uses a cheaper tier only once its measured success matches the configured tier, escalates on
-- retries, and reverts when quality drops. Deterministic internal decisions are reused from a workspace-scoped cache,
-- and long step histories are compacted. Every optimization is written to a savings ledger.
--
-- Additive only. Manual rollback:
--   DROP TABLE IF EXISTS llm_cache; DROP TABLE IF EXISTS optimizer_events; DROP TABLE IF EXISTS optimizer_observations;

CREATE TABLE optimizer_observations (
  id           bigserial PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  step_id      uuid REFERENCES task_steps(id) ON DELETE SET NULL,
  agent_slug   text NOT NULL,
  tier         text NOT NULL CHECK (tier IN ('fast', 'standard', 'advanced')),
  configured_tier text NOT NULL CHECK (configured_tier IN ('fast', 'standard', 'advanced')),
  success      boolean NOT NULL,
  cost_usd     numeric(12,6) NOT NULL DEFAULT 0,
  tokens       int NOT NULL DEFAULT 0,
  explored     boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX optimizer_obs_idx ON optimizer_observations(workspace_id, agent_slug, tier, created_at DESC);
-- One observation per step and tier: a step that fails on one tier and succeeds after escalation yields two.
CREATE UNIQUE INDEX optimizer_obs_step_idx ON optimizer_observations(step_id, tier) WHERE step_id IS NOT NULL;

CREATE TABLE optimizer_events (
  id           bigserial PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('downgrade', 'exploration', 'escalation', 'revert', 'cache_hit', 'compaction')),
  agent_slug   text,
  purpose      text,
  tokens_saved int NOT NULL DEFAULT 0,
  usd_saved    numeric(12,6) NOT NULL DEFAULT 0,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX optimizer_events_idx ON optimizer_events(workspace_id, created_at DESC);

CREATE TABLE llm_cache (
  workspace_id   uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  key_hash       text NOT NULL,
  purpose        text NOT NULL,
  response       jsonb NOT NULL,
  model          text NOT NULL,
  provider       text NOT NULL,
  prompt_tokens  int NOT NULL DEFAULT 0,
  completion_tokens int NOT NULL DEFAULT 0,
  cost_usd       numeric(12,6) NOT NULL DEFAULT 0,
  classification text NOT NULL DEFAULT 'internal',
  hits           int NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, key_hash)
);
CREATE INDEX llm_cache_expiry_idx ON llm_cache(expires_at);

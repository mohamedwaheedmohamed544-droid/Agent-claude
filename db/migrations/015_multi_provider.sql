-- 015: Multi-provider AI (Blueprint §8): provider, routing reason and fallback on every model call; model
-- evaluation results.
--
-- Additive only. Manual rollback:
--   DROP TABLE IF EXISTS model_eval_results; DROP TABLE IF EXISTS model_eval_runs;
--   ALTER TABLE usage_records DROP COLUMN IF EXISTS provider, DROP COLUMN IF EXISTS route_reason, DROP COLUMN IF EXISTS fallback_from;

ALTER TABLE usage_records ADD COLUMN provider text NOT NULL DEFAULT 'anthropic';
ALTER TABLE usage_records ADD COLUMN route_reason text;
ALTER TABLE usage_records ADD COLUMN fallback_from text;
CREATE INDEX usage_provider_idx ON usage_records(workspace_id, provider, created_at DESC);

CREATE TABLE model_eval_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  dataset       text NOT NULL,
  started_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);

CREATE TABLE model_eval_results (
  id            bigserial PRIMARY KEY,
  run_id        uuid NOT NULL REFERENCES model_eval_runs(id) ON DELETE CASCADE,
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider      text NOT NULL,
  model         text NOT NULL,
  case_key      text NOT NULL,
  category      text NOT NULL,
  passed        boolean NOT NULL,
  detail        text,
  latency_ms    int,
  cost_usd      numeric(12,6) NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX model_eval_ws_idx ON model_eval_results(workspace_id, provider, model, created_at DESC);

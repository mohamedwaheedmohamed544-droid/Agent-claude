-- 034: Nexus Skills Intelligence Platform, phase 5: Skills Factory (docs/NSIP_ARCHITECTURE.md §7).
--
-- * skill_sources: the owner-approved external sources skills may be acquired from (decision D6: starts empty).
-- * skill_imports: every import attempt (file, URL, package) with its screening report, duplicates and outcome.
-- * skill_generations: every AI-generated draft with its brief, outcome, model and cost.
-- * skill_recommendations: proposals from capability-gap detection and (phase 7) performance analysis. Never applied
--   automatically; the owner accepts or dismisses them.
-- * skill_gap_runs: when gap analysis last ran and what it saw (rate limiting and audit).
--
-- All rows here belong to the platform library (workspace_id NULL) or to one workspace's own library.
--
-- Manual rollback:
--   DROP TABLE IF EXISTS skill_gap_runs, skill_recommendations, skill_generations, skill_imports, skill_sources;

CREATE TABLE skill_sources (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label       text NOT NULL,
  -- Only URLs starting with this prefix may be fetched (https only, no credentials, no query strings).
  url_prefix  text NOT NULL UNIQUE CHECK (url_prefix ~ '^https://[a-z0-9.-]+(:[0-9]+)?/[^?#@\s]*$'),
  license     text,
  enabled     boolean NOT NULL DEFAULT true,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE skill_imports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,          -- NULL = global library
  source_type  text NOT NULL CHECK (source_type IN ('file','package','url')),
  source_ref   text NOT NULL,
  source_id    uuid REFERENCES skill_sources(id) ON DELETE SET NULL,
  sha256       text NOT NULL,
  license      text,
  status       text NOT NULL CHECK (status IN ('drafted','rejected','duplicate')),
  skill_key    text,
  version      int,
  report       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX skill_imports_ws_idx ON skill_imports(workspace_id, created_at DESC);
CREATE INDEX skill_imports_sha_idx ON skill_imports(sha256);

CREATE TABLE skill_generations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid REFERENCES workspaces(id) ON DELETE CASCADE,         -- NULL = global library
  brief         text NOT NULL,
  status        text NOT NULL CHECK (status IN ('drafted','rejected','failed')),
  skill_key     text,
  version       int,
  model         text,
  input_tokens  int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  cost_usd      numeric(12,6) NOT NULL DEFAULT 0,
  report        jsonb NOT NULL DEFAULT '{}'::jsonb,
  recommendation_id uuid,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX skill_generations_ws_idx ON skill_generations(workspace_id, created_at DESC);

CREATE TABLE skill_recommendations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('new','improve','consolidate','deprecate','reselect')),
  skill_key   text,
  -- Stable identity of the finding (e.g. hash of a gap cluster's top terms) so re-analysis updates instead of duplicating.
  signature   text NOT NULL UNIQUE,
  title       text NOT NULL,
  evidence    jsonb NOT NULL DEFAULT '{}'::jsonb,
  status      text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','dismissed')),
  decided_by  text,
  decided_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX skill_recommendations_status_idx ON skill_recommendations(status, updated_at DESC);

CREATE TABLE skill_gap_runs (
  id          bigserial PRIMARY KEY,
  ran_at      timestamptz NOT NULL DEFAULT now(),
  workspaces  int NOT NULL,
  signals     int NOT NULL,
  clusters    int NOT NULL
);

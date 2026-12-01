-- 035: Nexus Skills Intelligence Platform, phase 6: governance (docs/NSIP_ARCHITECTURE.md §9).
--
-- * skill_reviews: append-only record of every lifecycle transition of a skill version
--   (DRAFT → VALIDATION → TESTING → REVIEW → APPROVED → ACTIVE → DEPRECATED, plus rejections and rollbacks).
-- * skill_access_rules: the owner's allow / deny / require rules, so skills can be restricted to (or required for)
--   particular workspaces, agents or departments without editing agents. Skills still never grant permissions.
-- * platform_skill_settings: one row of platform-wide settings (billing workspace for generation and tests,
--   discovery switch and thresholds).
--
-- Manual rollback:
--   DROP TABLE IF EXISTS platform_skill_settings, skill_access_rules, skill_reviews;

CREATE TABLE skill_reviews (
  id           bigserial PRIMARY KEY,
  workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,   -- NULL = global library
  skill_key    text NOT NULL,
  version      int NOT NULL,
  from_stage   text NOT NULL,
  to_stage     text NOT NULL,
  decision     text NOT NULL CHECK (decision IN ('passed','failed','approved','rejected','activated','rolled_back','deprecated','restored','submitted')),
  reason       text,
  report       jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor        text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX skill_reviews_skill_idx ON skill_reviews(workspace_id, skill_key, id DESC);
-- Append-only.
CREATE FUNCTION skill_reviews_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'skill_reviews is append-only'; END $$;
CREATE TRIGGER skill_reviews_no_update BEFORE UPDATE OR DELETE ON skill_reviews FOR EACH ROW
  WHEN (pg_trigger_depth() < 1) EXECUTE FUNCTION skill_reviews_immutable();

CREATE TABLE skill_access_rules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_key    text NOT NULL,
  -- The workspace the rule applies in (NULL = every workspace).
  workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  target_kind  text NOT NULL CHECK (target_kind IN ('workspace','agent','department')),
  -- agent slug or department key; NULL for target_kind 'workspace' (the rule's workspace, or all workspaces).
  target_key   text,
  effect       text NOT NULL CHECK (effect IN ('allow','deny','require')),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((target_kind = 'workspace') = (target_key IS NULL))
);
CREATE UNIQUE INDEX skill_access_rules_uniq ON skill_access_rules (skill_key, COALESCE(workspace_id, '00000000-0000-0000-0000-000000000000'::uuid), target_kind, COALESCE(target_key, ''), effect);
CREATE INDEX skill_access_rules_ws_idx ON skill_access_rules(workspace_id);

CREATE TABLE platform_skill_settings (
  id                   smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  billing_workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
  discovery_enabled    boolean NOT NULL DEFAULT true,
  auto_select          real NOT NULL DEFAULT 0.55 CHECK (auto_select BETWEEN 0.3 AND 0.95),
  suggest              real NOT NULL DEFAULT 0.35 CHECK (suggest BETWEEN 0.1 AND 0.9),
  max_index            int  NOT NULL DEFAULT 6 CHECK (max_index BETWEEN 0 AND 12),
  updated_by           text,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (suggest <= auto_select)
);
INSERT INTO platform_skill_settings(id) VALUES (1);

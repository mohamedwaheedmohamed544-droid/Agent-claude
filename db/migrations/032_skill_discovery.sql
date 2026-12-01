-- 032: Nexus Skills Intelligence Platform, phase 3: discovery (docs/NSIP_ARCHITECTURE.md §5).
--
-- * skills.required_clearance / required_capabilities: projected from the active version so discovery can filter
--   by an agent's data clearance without loading full definitions.
-- * skill_gap_signals: steps and searches for which no sufficiently relevant skill existed (input for capability-gap
--   detection in phase 5). Workspace-scoped; the excerpt is redacted and truncated.
--
-- Manual rollback:
--   DROP TABLE IF EXISTS skill_gap_signals;
--   ALTER TABLE skills DROP COLUMN IF EXISTS required_clearance, DROP COLUMN IF EXISTS required_capabilities;

ALTER TABLE skills
  ADD COLUMN required_clearance text NOT NULL DEFAULT 'internal' CHECK (required_clearance IN ('internal','confidential','restricted')),
  ADD COLUMN required_capabilities text[] NOT NULL DEFAULT '{}';

-- Backfill from the active version's content and executable contract (the stricter of the two).
UPDATE skills s SET
  required_clearance = coalesce((
    SELECT CASE GREATEST(
             CASE coalesce(v.content->>'requiredClearance', 'internal') WHEN 'restricted' THEN 3 WHEN 'confidential' THEN 2 ELSE 1 END,
             CASE coalesce(v.definition->>'requiredClearance', 'internal') WHEN 'restricted' THEN 3 WHEN 'confidential' THEN 2 ELSE 1 END)
           WHEN 3 THEN 'restricted' WHEN 2 THEN 'confidential' ELSE 'internal' END
      FROM skill_versions v
     WHERE v.workspace_id IS NOT DISTINCT FROM s.workspace_id AND v.skill_key = s.key AND v.version = coalesce(s.active_version, s.published_version)), 'internal'),
  required_capabilities = coalesce((
    SELECT ARRAY(SELECT jsonb_array_elements_text(coalesce(v.content->'requiredCapabilities', '[]'::jsonb)))
      FROM skill_versions v
     WHERE v.workspace_id IS NOT DISTINCT FROM s.workspace_id AND v.skill_key = s.key AND v.version = coalesce(s.active_version, s.published_version)), '{}')
 WHERE coalesce(s.active_version, s.published_version) IS NOT NULL;

CREATE TABLE skill_gap_signals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_slug    text,
  task_id       uuid REFERENCES tasks(id) ON DELETE SET NULL,
  step_id       uuid REFERENCES task_steps(id) ON DELETE SET NULL,
  source        text NOT NULL CHECK (source IN ('step','search')),
  query_hash    text NOT NULL,
  query_excerpt text NOT NULL,
  best_score    real NOT NULL,
  best_key      text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX skill_gap_signals_ws_idx ON skill_gap_signals(workspace_id, created_at DESC);
CREATE INDEX skill_gap_signals_hash_idx ON skill_gap_signals(query_hash);
CREATE UNIQUE INDEX skill_gap_signals_step_once ON skill_gap_signals(step_id, source) WHERE step_id IS NOT NULL AND source = 'step';

-- Search document v2: Arabic text is normalised the same way discovery normalises queries (alef/yaa variants unified,
-- definite-article and conjunction prefixes removed), so "المناقصات" finds "مناقصة". English is unchanged.
CREATE OR REPLACE FUNCTION nexus_norm_ar(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(translate(coalesce(t, ''), 'إأآى', 'اااي'), '(^|[^[:alnum:]])(وال|بال|كال|فال|لل|ال)([[:alnum:]]{3,})', '\1\3', 'g')
$$;

CREATE OR REPLACE FUNCTION skills_tsv_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.tsv :=
    setweight(to_tsvector('simple', nexus_norm_ar(coalesce(NEW.name, '') || ' ' || coalesce(NEW.name_ar, '') || ' ' || replace(coalesce(NEW.key, ''), '_', ' '))), 'A') ||
    setweight(to_tsvector('simple', nexus_norm_ar(array_to_string(coalesce(NEW.keywords, '{}'), ' '))), 'A') ||
    setweight(to_tsvector('simple', nexus_norm_ar(NEW.summary)), 'B') ||
    setweight(to_tsvector('simple', nexus_norm_ar(coalesce(NEW.description, '') || ' ' || coalesce(NEW.category, ''))), 'C') ||
    setweight(to_tsvector('simple', nexus_norm_ar(coalesce((SELECT string_agg(v->>'name' || ' ' || coalesce(v->>'summary', ''), ' ') FROM jsonb_each(NEW.i18n) AS e(k, v)), ''))), 'B');
  RETURN NEW;
END $$;
-- Rebuild every search document with the new function.
UPDATE skills SET tsv = NULL;

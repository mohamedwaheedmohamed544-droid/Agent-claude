-- 038: Nexus Skills Intelligence Platform, phase 8: Token Intelligence and learning integration (docs/NSIP_ARCHITECTURE.md §8).
--
-- * skill_runs.start_tier: the tier a run STARTED at (tier = where it ended after a controlled escalation), so the
--   optimizer can learn per skill which tier is enough.
-- * skill_step_usage.loaded_tokens: skill content (L2/L3) loaded into a step, for the per-step context budget and
--   token accounting.
-- * platform_skill_settings.context_budget_tokens: the most skill content one step may load.
--
-- Manual rollback:
--   ALTER TABLE skill_runs DROP COLUMN IF EXISTS start_tier;
--   ALTER TABLE skill_step_usage DROP COLUMN IF EXISTS loaded_tokens;
--   ALTER TABLE platform_skill_settings DROP COLUMN IF EXISTS context_budget_tokens;

ALTER TABLE skill_runs ADD COLUMN start_tier text;
UPDATE skill_runs SET start_tier = CASE WHEN attempts > 1 AND tier = 'advanced' THEN 'standard' WHEN attempts > 1 AND tier = 'standard' THEN 'fast' ELSE tier END
 WHERE tier IS NOT NULL;
CREATE INDEX skill_runs_tier_idx ON skill_runs(skill_key, start_tier, created_at DESC) WHERE NOT is_test;

ALTER TABLE skill_step_usage ADD COLUMN loaded_tokens int NOT NULL DEFAULT 0;

ALTER TABLE platform_skill_settings ADD COLUMN context_budget_tokens int NOT NULL DEFAULT 6000 CHECK (context_budget_tokens BETWEEN 1000 AND 30000);

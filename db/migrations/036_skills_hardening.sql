-- 036: Nexus Skills Intelligence Platform: security hardening from the 2026-12-01 security baseline.
--
-- * skills.availability (S-1): separates "authorized" from "discoverable". 'all' = the owner made the skill available to
--   every workspace's equipped agents; 'restricted' = only agents it is assigned to or that match an allow/require rule.
--   Existing skills keep today's behaviour ('all', decision D4); new global skills start restricted (staged rollout).
-- * skill_runs.authorized_by (S-1): why a run was allowed (assigned, allow_rule, require_rule, available_to_all,
--   workspace_skill, test, trusted).
-- * workspaces.is_platform_internal (G-1): only a workspace the owner explicitly confirmed as the platform's own can be
--   billed for platform skill generation and library tests.
--
-- Manual rollback:
--   ALTER TABLE skills DROP COLUMN IF EXISTS availability;
--   ALTER TABLE skill_runs DROP COLUMN IF EXISTS authorized_by;
--   ALTER TABLE workspaces DROP COLUMN IF EXISTS is_platform_internal;
--   ALTER TABLE skill_sources DROP CONSTRAINT IF EXISTS skill_sources_prefix_slash;

ALTER TABLE skills ADD COLUMN availability text NOT NULL DEFAULT 'all' CHECK (availability IN ('all','restricted'));
ALTER TABLE skill_runs ADD COLUMN authorized_by text;
ALTER TABLE workspaces ADD COLUMN is_platform_internal boolean NOT NULL DEFAULT false;
-- A billing workspace chosen before this migration is treated as confirmed (the owner chose it explicitly).
UPDATE workspaces SET is_platform_internal = true WHERE id = (SELECT billing_workspace_id FROM platform_skill_settings WHERE id = 1);

-- S-3: approved source prefixes must end with "/" so they can never match a sibling path
-- (https://host/org/repo would otherwise also match https://host/org/repo-evil/…). Non-conforming sources are disabled.
UPDATE skill_sources SET enabled = false WHERE url_prefix !~ '/$';
ALTER TABLE skill_sources ADD CONSTRAINT skill_sources_prefix_slash CHECK (url_prefix ~ '/$' OR NOT enabled);

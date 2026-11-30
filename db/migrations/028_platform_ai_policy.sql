-- 028: Platform AI policy (Super Admin blueprint, Phase 1 step 7).
-- One row: providers disabled and models blocked for the whole platform. Workspaces keep their own AI policy; the
-- effective policy is the workspace's choices minus what the platform disallows (nothing a customer saved is rewritten).
-- Defaults allow everything, so behaviour is unchanged until an owner changes it.
-- Manual rollback:
--   DROP TABLE IF EXISTS platform_ai_policy;

CREATE TABLE platform_ai_policy (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  disabled_providers text[] NOT NULL DEFAULT '{}',
  blocked_models text[] NOT NULL DEFAULT '{}',   -- exact model ids, or a prefix ending in '*'
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform_ai_policy(id) VALUES (1) ON CONFLICT (id) DO NOTHING;

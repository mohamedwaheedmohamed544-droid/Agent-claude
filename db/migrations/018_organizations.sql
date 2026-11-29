-- 018: Organization accounts (Product Master V1.1 §5). An organization owns several workspaces; its owners and
-- admins administer every workspace it owns (resolved in getMembership / listMemberships, as workspace 'admin').
-- Individual accounts are unchanged: a workspace with organization_id NULL behaves exactly as before.
--
-- Additive only. Manual rollback:
--   ALTER TABLE audit_logs DROP COLUMN IF EXISTS organization_id;
--   ALTER TABLE workspaces DROP COLUMN IF EXISTS organization_id;
--   DROP TABLE IF EXISTS organization_members; DROP TABLE IF EXISTS organizations;

CREATE TABLE organizations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE organization_members (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX organization_members_user_idx ON organization_members(user_id);

-- RESTRICT: an organization cannot be deleted while it still owns workspaces.
ALTER TABLE workspaces ADD COLUMN organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
CREATE INDEX workspaces_org_idx ON workspaces(organization_id) WHERE organization_id IS NOT NULL;

ALTER TABLE audit_logs ADD COLUMN organization_id uuid REFERENCES organizations(id) ON DELETE SET NULL;
CREATE INDEX audit_org_idx ON audit_logs(organization_id, created_at DESC) WHERE organization_id IS NOT NULL;

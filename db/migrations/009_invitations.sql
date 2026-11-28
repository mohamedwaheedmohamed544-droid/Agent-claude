-- 009: Workspace invitations with explicit acceptance (replaces adding people without consent).
--
-- Additive only. Manual rollback:
--   DROP TABLE IF EXISTS workspace_invitations;

CREATE TABLE workspace_invitations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email        text NOT NULL,
  role         text NOT NULL CHECK (role IN ('admin','member','viewer')),
  token_hash   text NOT NULL UNIQUE,          -- SHA-256 of the secret link token; the token itself is never stored
  invited_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  accepted_at  timestamptz,
  accepted_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_at   timestamptz
);
CREATE INDEX invitations_ws_idx ON workspace_invitations(workspace_id, created_at DESC);

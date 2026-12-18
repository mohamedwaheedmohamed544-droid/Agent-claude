-- Review and assign a migration number before enabling the feature. Never run at build time as a proposal.
CREATE TABLE assistant_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id text NOT NULL, redirect_uri text NOT NULL, resource text NOT NULL,
  scope text NOT NULL, challenge text NOT NULL,
  code_hash text UNIQUE, token_hash text UNIQUE,
  expires_at timestamptz NOT NULL,
  CHECK ((code_hash IS NULL) <> (token_hash IS NULL))
);
CREATE INDEX assistant_grants_owner ON assistant_grants(user_id,workspace_id,client_id);
CREATE INDEX assistant_grants_expiry ON assistant_grants(expires_at);
CREATE TABLE assistant_drafts (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id text NOT NULL, request_id uuid NOT NULL,
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY(workspace_id,user_id,client_id,request_id)
);

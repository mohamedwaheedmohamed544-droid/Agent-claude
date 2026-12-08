-- 045: Prevent a retried usage write (recordUsage retries on a failed INSERT, in case the first attempt actually
-- committed but the client didn't observe it — e.g. a connection drop right after commit) from double-recording the
-- same provider call. The existing index on (provider, provider_request_id) was never unique, so a retry after an
-- unobserved success could insert the same call twice, double-counting its cost in admin cost/margin dashboards.
-- Scoped to (workspace_id, provider, provider_request_id) rather than just (provider, provider_request_id): provider
-- request ids are unique per call in practice, but nothing here needs to assume they are unique *across workspaces*.
--
-- Manual rollback:
--   DROP INDEX usage_provider_request_idx; (recreates the plain index 042 had)
--   CREATE INDEX usage_provider_request_idx ON usage_records(provider, provider_request_id) WHERE provider_request_id IS NOT NULL;

DROP INDEX usage_provider_request_idx;
CREATE UNIQUE INDEX usage_provider_request_idx ON usage_records(workspace_id, provider, provider_request_id) WHERE provider_request_id IS NOT NULL;

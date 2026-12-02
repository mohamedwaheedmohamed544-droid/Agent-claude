-- 042: Complete, authoritative AI usage per call (Commercial Billing Engine §2: billable units by type).
--
-- usage_records already holds prompt (input incl. cache) and completion tokens. The cost of a call depends on the
-- split, so each component is now stored separately, with the provider's request id for reconciliation:
--   input_tokens         uncached input tokens
--   cache_read_tokens    input tokens served from the provider's prompt cache (billed far lower)
--   cache_write_tokens   input tokens written to the cache (billed higher), of which
--   cache_write_1h_tokens were written with a 1-hour lifetime (billed higher again)
--   search_requests      server-side web searches run during the call (billed per search)
--   reasoning_tokens     reasoning tokens reported by the provider (already included in completion_tokens)
--   provider_request_id  the provider's id for the request
-- Existing rows keep NULLs (their split was not recorded). Embedding calls are now recorded with provider 'voyage'.
--
-- Manual rollback:
--   ALTER TABLE usage_records DROP COLUMN input_tokens, DROP COLUMN cache_read_tokens, DROP COLUMN cache_write_tokens,
--     DROP COLUMN cache_write_1h_tokens, DROP COLUMN search_requests, DROP COLUMN reasoning_tokens, DROP COLUMN provider_request_id;

ALTER TABLE usage_records
  ADD COLUMN input_tokens          int CHECK (input_tokens >= 0),
  ADD COLUMN cache_read_tokens     int CHECK (cache_read_tokens >= 0),
  ADD COLUMN cache_write_tokens    int CHECK (cache_write_tokens >= 0),
  ADD COLUMN cache_write_1h_tokens int CHECK (cache_write_1h_tokens >= 0),
  ADD COLUMN search_requests       int CHECK (search_requests >= 0),
  ADD COLUMN reasoning_tokens      int CHECK (reasoning_tokens >= 0),
  ADD COLUMN provider_request_id   text;

CREATE INDEX usage_provider_request_idx ON usage_records(provider, provider_request_id) WHERE provider_request_id IS NOT NULL;

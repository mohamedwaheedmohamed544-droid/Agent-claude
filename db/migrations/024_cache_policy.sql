-- 024: AI cache governance (engineering hardening, final continuation).
-- Each cached answer records a fingerprint of the workspace AI policy it was produced under. A hit is served only if
-- the fingerprint, the classification and the producing provider are still valid under the current policy.
-- Existing rows have no fingerprint: they are treated as a miss and deleted on first lookup, then re-created on the
-- next model call. Additive and nullable; no data is lost except reusable cache entries.
-- Manual rollback:
--   ALTER TABLE llm_cache DROP COLUMN IF EXISTS policy_hash;

ALTER TABLE llm_cache ADD COLUMN policy_hash text;

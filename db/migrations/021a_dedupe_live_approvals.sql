-- 021a: Data clean-up required by 022 (engineering hardening). Sorts before 022 so it runs first on databases where
-- 022 has not been applied yet.
--
-- Before 022, the platform allowed several approvals for the same step and exact parameters, and an approval was
-- marked 'executed' before its tool ran, so a duplicate could stay 'approved' indefinitely. 022 adds a unique index
-- allowing at most one live ('approved'/'executing') approval per (step_id, params_hash); duplicates would make that
-- index — and the deployment — fail.
--
-- Keeps the newest 'approved' row per (step_id, params_hash) and marks older duplicates 'expired' (a status the
-- pre-022 schema already allows), so none of them can be executed later. Rows are not deleted; decided_at and
-- decided_by are preserved. Idempotent; a no-op when there are no duplicates (or when 022 already enforces the index).
-- Manual rollback: not needed (status-only change on rows that were superseded duplicates).

UPDATE approvals a SET status = 'expired'
 WHERE a.status = 'approved' AND a.step_id IS NOT NULL
   AND EXISTS (
     SELECT 1 FROM approvals b
      WHERE b.step_id = a.step_id AND b.params_hash = a.params_hash AND b.status = 'approved'
        AND (b.created_at, b.id) > (a.created_at, a.id));

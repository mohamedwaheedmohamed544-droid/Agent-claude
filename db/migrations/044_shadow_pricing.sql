-- 044: Every AI call is priced when it is recorded (Commercial Billing Engine §3, step 3: "price alongside, charge nobody").
--
-- usage_records gains the pricing of the call, computed with the rate card, exchange rate and billing settings in force:
--   pricing_status  'priced'   a published rate card covers the model
--                   'unpriced' no published card covers it (shown as a warning in the admin panel)
--                   'free'     nothing billable (runtime-cache reuse, failed attempts with no usage)
--   cost_sar        provider cost in SAR (cost_usd × exchange rate); cost_usd now comes from the rate card when priced
--   price_sar       target commercial price (cost ÷ (1 − target margin)), unrounded; credits are rounded per execution
--   pricing         the versions used: { card, cardVersion, pattern, fx, settings }
-- Nothing is charged: these figures feed the admin panel's pricing preview until charging is switched on.
--
-- Manual rollback:
--   ALTER TABLE usage_records DROP COLUMN pricing_status, DROP COLUMN cost_sar, DROP COLUMN price_sar, DROP COLUMN pricing;

ALTER TABLE usage_records
  ADD COLUMN pricing_status text CHECK (pricing_status IN ('priced', 'unpriced', 'free')),
  ADD COLUMN cost_sar       numeric(18,8) CHECK (cost_sar >= 0),
  ADD COLUMN price_sar      numeric(18,8) CHECK (price_sar >= 0),
  ADD COLUMN pricing        jsonb;

CREATE INDEX usage_pricing_period_idx ON usage_records(created_at, workspace_id) WHERE pricing_status IS NOT NULL;

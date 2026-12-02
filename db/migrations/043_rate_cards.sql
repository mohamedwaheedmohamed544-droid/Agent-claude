-- 043: Provider rate cards and exchange rates (Commercial Billing Engine §2–§3, §10).
--
-- rate_cards        versioned price lists per provider: draft → published (immutable) → retired. A call is priced with the
--                   provider's published card with the latest effective_from not after the call.
-- rate_card_items   prices per model (exact id, or a prefix ending in '*'), in USD: per 1M input / output / cache-read /
--                   cache-write (5-minute) / cache-write (1-hour) tokens, and per web search.
-- fx_rates          versioned, append-only USD→SAR rates.
-- Seeded as DRAFTS from the estimates that were hard-coded in the application: nothing is priced from them until the
-- platform owner checks them against the providers' price lists and publishes.
--
-- Manual rollback: DROP TABLE IF EXISTS rate_card_items, rate_cards, fx_rates; DROP FUNCTION IF EXISTS rate_card_lock();

CREATE TABLE fx_rates (
  version       int PRIMARY KEY CHECK (version > 0),
  currency      text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  sar_per_unit  numeric(12,6) NOT NULL CHECK (sar_per_unit > 0),
  reason        text,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER fx_rates_append_only BEFORE UPDATE OR DELETE ON fx_rates FOR EACH ROW EXECUTE FUNCTION billing_append_only();
INSERT INTO fx_rates(version, sar_per_unit, reason, created_by) VALUES (1, 3.75, 'Official SAR/USD peg (3.75). Confirm before go-live.', 'migration');

CREATE TABLE rate_cards (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider        text NOT NULL CHECK (provider IN ('anthropic', 'openai', 'google', 'voyage')),
  version         int NOT NULL CHECK (version > 0),
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'retired')),
  effective_from  timestamptz,
  notes           text NOT NULL DEFAULT '',
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  published_by    text,
  published_at    timestamptz,
  UNIQUE (provider, version),
  CHECK (status = 'draft' OR effective_from IS NOT NULL)
);
CREATE INDEX rate_cards_lookup_idx ON rate_cards(provider, effective_from DESC) WHERE status = 'published';

CREATE TABLE rate_card_items (
  card_id               uuid NOT NULL REFERENCES rate_cards(id) ON DELETE CASCADE,
  model_pattern         text NOT NULL CHECK (model_pattern ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}\*?$'),
  input_per_mtok        numeric(14,6) NOT NULL DEFAULT 0 CHECK (input_per_mtok >= 0),
  output_per_mtok       numeric(14,6) NOT NULL DEFAULT 0 CHECK (output_per_mtok >= 0),
  cache_read_per_mtok   numeric(14,6) NOT NULL DEFAULT 0 CHECK (cache_read_per_mtok >= 0),
  cache_write_per_mtok  numeric(14,6) NOT NULL DEFAULT 0 CHECK (cache_write_per_mtok >= 0),
  cache_write_1h_per_mtok numeric(14,6) NOT NULL DEFAULT 0 CHECK (cache_write_1h_per_mtok >= 0),
  per_search            numeric(14,6) NOT NULL DEFAULT 0 CHECK (per_search >= 0),
  PRIMARY KEY (card_id, model_pattern)
);

-- Published cards and their items never change; the only change allowed on a published card is retiring it.
CREATE FUNCTION rate_card_lock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text;
BEGIN
  IF TG_TABLE_NAME = 'rate_cards' THEN
    IF TG_OP = 'DELETE' AND OLD.status <> 'draft' THEN RAISE EXCEPTION 'published rate cards cannot be deleted' USING ERRCODE = 'insufficient_privilege'; END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'published' AND NOT (NEW.status = 'retired' AND NEW.provider = OLD.provider AND NEW.version = OLD.version
        AND NEW.effective_from = OLD.effective_from AND NEW.notes = OLD.notes) THEN
      RAISE EXCEPTION 'published rate cards are immutable (only retiring is allowed)' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'retired' THEN RAISE EXCEPTION 'retired rate cards are immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
    RETURN COALESCE(NEW, OLD);
  END IF;
  SELECT status INTO s FROM rate_cards WHERE id = COALESCE(NEW.card_id, OLD.card_id);
  -- s IS NULL: the card itself is being deleted (only drafts can be), cascading to its items.
  IF s IS NOT NULL AND s <> 'draft' THEN RAISE EXCEPTION 'items of a published rate card are immutable' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER rate_cards_lock BEFORE UPDATE OR DELETE ON rate_cards FOR EACH ROW EXECUTE FUNCTION rate_card_lock();
CREATE TRIGGER rate_card_items_lock BEFORE INSERT OR UPDATE OR DELETE ON rate_card_items FOR EACH ROW EXECUTE FUNCTION rate_card_lock();

-- Drafts seeded from the former hard-coded estimates (USD per 1M tokens). Cache reads 0.1×, cache writes 1.25× (5 min)
-- and 2× (1 hour) of input; Claude web search USD 0.01 each. Every figure must be verified before publishing.
WITH cards AS (
  INSERT INTO rate_cards(provider, version, notes, created_by) VALUES
    ('anthropic', 1, 'Seeded from former in-code estimates. Verify every price against Anthropic''s price list before publishing.', 'migration'),
    ('openai', 1, 'Seeded from former in-code estimates. Verify every price against OpenAI''s price list before publishing.', 'migration'),
    ('google', 1, 'Seeded from former in-code estimates. Verify every price against Google''s price list before publishing.', 'migration'),
    ('voyage', 1, 'Embedding price not known: enter it from Voyage AI''s price list before publishing.', 'migration')
  RETURNING id, provider
), seed(provider, pattern, input, output, search) AS (VALUES
  ('anthropic', 'claude-fable-5-2*', 8, 40, 0.01), ('anthropic', 'claude-fable-5*', 10, 50, 0.01),
  ('anthropic', 'claude-opus-5-5*', 4, 20, 0.01), ('anthropic', 'claude-opus-5*', 5, 25, 0.01), ('anthropic', 'claude-opus-4*', 5, 25, 0.01),
  ('anthropic', 'claude-sonnet-5*', 2, 10, 0.01), ('anthropic', 'claude-sonnet-4*', 3, 15, 0.01),
  ('anthropic', 'claude-haiku-5-5*', 0.1, 0.5, 0.01), ('anthropic', 'claude-haiku-4-5*', 1, 5, 0.01),
  ('openai', 'gpt-5-mini*', 0.25, 2, 0), ('openai', 'gpt-5*', 1.25, 10, 0),
  ('google', 'gemini-2.5-flash*', 0.3, 2.5, 0), ('google', 'gemini-2.5-pro*', 1.25, 10, 0),
  ('voyage', 'voyage-4*', 0, 0, 0)
)
INSERT INTO rate_card_items(card_id, model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, cache_write_1h_per_mtok, per_search)
SELECT c.id, s.pattern, s.input, s.output, s.input * 0.1, s.input * 1.25, s.input * 2, s.search FROM seed s JOIN cards c ON c.provider = s.provider;

-- 046: Voyage's embedding price was seeded as unknown (0, 0, 0) in migration 043 — "enter it from Voyage AI's price
-- list before publishing". Filling it in now so the Voyage draft can actually be published: at $0 input, publishCard()
-- (src/lib/billing/pricing.ts) would refuse the card unless allowZeroPrices is explicitly set, and even then every
-- embedding call would price at SAR 0 forever.
--
-- Verified against Voyage AI's own pricing page (https://docs.voyageai.com/docs/pricing, fetched live) for the
-- "voyage-4" model — the DEFAULT_EMBEDDING_MODEL in src/lib/ai/models.ts and, absent a VOYAGE_EMBEDDING_MODEL
-- override, the only embedding model this platform calls: $0.06 per 1M tokens, no separate output price (embeddings
-- have no output tokens, which is why rate_cards.ts already waives the output-price check for provider='voyage').
-- Scoped to the still-draft 'voyage-4*' item only: a published card is immutable (rate_card_lock), so this can only
-- ever touch the draft seeded by 043, never a card that has already gone live.
--
-- Manual rollback: UPDATE rate_card_items SET input_per_mtok = 0 WHERE card_id IN (SELECT id FROM rate_cards WHERE provider='voyage' AND status='draft') AND model_pattern = 'voyage-4*';

UPDATE rate_card_items
SET input_per_mtok = 0.06
WHERE card_id IN (SELECT id FROM rate_cards WHERE provider = 'voyage' AND status = 'draft')
  AND model_pattern = 'voyage-4*';

UPDATE rate_cards
SET notes = 'Voyage-4 priced at USD 0.06 / 1M tokens, verified against https://docs.voyageai.com/docs/pricing. No output price: embeddings have no output tokens.'
WHERE provider = 'voyage' AND status = 'draft';

-- 013: Classification of long-term memory (Blueprint §9.3, §9.6 "controlled memory access").
--
-- Additive only. Manual rollback:
--   ALTER TABLE memory_items DROP COLUMN IF EXISTS classification;

ALTER TABLE memory_items ADD COLUMN classification text NOT NULL DEFAULT 'internal'
  CHECK (classification IN ('public','internal','confidential','restricted'));

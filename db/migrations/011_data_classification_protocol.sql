-- 011: Data classification (Blueprint §9.3) and the agent collaboration protocol record (§7.3).
--
-- Additive only. Manual rollback:
--   ALTER TABLE knowledge_files DROP COLUMN IF EXISTS classification;
--   ALTER TABLE generated_artifacts DROP COLUMN IF EXISTS classification;
--   ALTER TABLE agent_messages DROP COLUMN IF EXISTS purpose, DROP COLUMN IF EXISTS expected_output,
--     DROP COLUMN IF EXISTS data_classification, DROP COLUMN IF EXISTS permission, DROP COLUMN IF EXISTS status;

ALTER TABLE knowledge_files ADD COLUMN classification text NOT NULL DEFAULT 'internal'
  CHECK (classification IN ('public','internal','confidential','restricted'));
ALTER TABLE generated_artifacts ADD COLUMN classification text NOT NULL DEFAULT 'internal'
  CHECK (classification IN ('public','internal','confidential','restricted'));

-- Every delegation / hand-off between agents carries its business purpose, the expected output, the
-- classification of the data it carries and the result of the permission check performed before delivery.
ALTER TABLE agent_messages ADD COLUMN purpose text;
ALTER TABLE agent_messages ADD COLUMN expected_output text;
ALTER TABLE agent_messages ADD COLUMN data_classification text NOT NULL DEFAULT 'internal'
  CHECK (data_classification IN ('public','internal','confidential','restricted'));
ALTER TABLE agent_messages ADD COLUMN permission jsonb;
ALTER TABLE agent_messages ADD COLUMN status text NOT NULL DEFAULT 'delivered' CHECK (status IN ('delivered','blocked'));

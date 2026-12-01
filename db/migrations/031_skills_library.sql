-- 031: Nexus Skills Intelligence Platform, phase 2: the skills library (docs/NSIP_ARCHITECTURE.md §4).
--
-- Extends the existing skills tables instead of creating parallel ones:
--   * skill_domains: an owner-managed hierarchy (domain → category → subcategory, any depth).
--   * skills: domain, L1 metadata (summary, keywords, translations), lifecycle, kill switch, classification, source,
--     the active library version, and a search document + optional embedding for discovery.
--   * skill_versions: the full skill content per version (instructions, methodology, examples, evaluation criteria,
--     dependencies, required capabilities), an integrity hash, a change note and a lifecycle stage. `definition`
--     (the executable contract) becomes optional: instruction-only skills have none.
--   * skill_resources: supporting files (templates, references, examples) per version, with sha256 integrity.
--
-- Additive and backward compatible: every existing skill becomes lifecycle 'active', keeps working exactly as before,
-- and receives a library version that mirrors its current content.
--
-- Manual rollback:
--   DROP TRIGGER IF EXISTS skills_tsv_trg ON skills; DROP FUNCTION IF EXISTS skills_tsv_update();
--   DROP TABLE IF EXISTS skill_resources;
--   DELETE FROM skill_versions WHERE definition IS NULL; ALTER TABLE skill_versions ALTER COLUMN definition SET NOT NULL;
--   ALTER TABLE skill_versions DROP COLUMN IF EXISTS content, DROP COLUMN IF EXISTS content_hash,
--     DROP COLUMN IF EXISTS change_note, DROP COLUMN IF EXISTS validation, DROP COLUMN IF EXISTS stage;
--   ALTER TABLE skills DROP COLUMN IF EXISTS domain_id, DROP COLUMN IF EXISTS summary, DROP COLUMN IF EXISTS keywords,
--     DROP COLUMN IF EXISTS i18n, DROP COLUMN IF EXISTS lifecycle, DROP COLUMN IF EXISTS enabled,
--     DROP COLUMN IF EXISTS classification, DROP COLUMN IF EXISTS source, DROP COLUMN IF EXISTS active_version,
--     DROP COLUMN IF EXISTS tsv, DROP COLUMN IF EXISTS embedding, DROP COLUMN IF EXISTS embedding_model,
--     DROP COLUMN IF EXISTS embedded_hash;
--   DROP TABLE IF EXISTS skill_domains;

-- ───────── Domains (global; managed by the platform owner) ─────────
CREATE TABLE skill_domains (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id   uuid REFERENCES skill_domains(id) ON DELETE RESTRICT,
  key         text NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_]{1,59}$'),
  name        text NOT NULL,
  name_ar     text NOT NULL,
  description text NOT NULL DEFAULT '',
  i18n        jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort        int NOT NULL DEFAULT 0,
  enabled     boolean NOT NULL DEFAULT true,
  builtin     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (parent_id IS DISTINCT FROM id)
);
CREATE INDEX skill_domains_parent_idx ON skill_domains(parent_id, sort);

INSERT INTO skill_domains(key, name, name_ar, sort, builtin) VALUES
  ('marketing_growth',           'Marketing & Growth',                     'التسويق والنمو',                 1, true),
  ('business_development_sales', 'Business Development & Sales',           'تطوير الأعمال والمبيعات',        2, true),
  ('strategy_management',        'Strategy & Management',                  'الاستراتيجية والإدارة',          3, true),
  ('data_bi',                    'Data Science & Business Intelligence',   'علوم البيانات وذكاء الأعمال',    4, true),
  ('software_engineering',       'Software Engineering',                   'هندسة البرمجيات',                5, true),
  ('ai_ml',                      'AI & Machine Learning',                  'الذكاء الاصطناعي وتعلم الآلة',   6, true),
  ('finance_accounting',         'Finance & Accounting',                   'المالية والمحاسبة',              7, true),
  ('legal_compliance',           'Legal & Compliance',                     'الشؤون القانونية والامتثال',      8, true),
  ('research_intelligence',      'Research & Intelligence',                'البحث والاستخبارات',             9, true),
  ('design_creative',            'Design & Creative',                      'التصميم والإبداع',               10, true),
  ('project_operations',         'Project & Operations Management',        'إدارة المشاريع والعمليات',       11, true),
  ('human_resources',            'Human Resources',                        'الموارد البشرية',                12, true),
  ('communication_pr',           'Communication & Public Relations',       'الاتصال والعلاقات العامة',        13, true),
  ('education_learning',         'Education & Learning',                   'التعليم والتعلم',                14, true),
  ('productivity_admin',         'Productivity & Administration',          'الإنتاجية والشؤون الإدارية',      15, true);

-- Categories that hold the existing built-in skills.
INSERT INTO skill_domains(parent_id, key, name, name_ar, sort, builtin)
SELECT d.id, c.key, c.name, c.name_ar, c.sort, true
  FROM (VALUES
    ('research_intelligence',      'desk_research',            'Desk research',               'البحث المكتبي',             1),
    ('research_intelligence',      'competitive_intelligence', 'Competitive intelligence',    'استخبارات المنافسين',        2),
    ('legal_compliance',           'tenders_contracts',        'Tenders & contracts',         'المناقصات والعقود',          1),
    ('productivity_admin',         'document_processing',      'Document processing',         'معالجة المستندات',           1),
    ('productivity_admin',         'coordination_scheduling',  'Coordination & scheduling',   'التنسيق والجدولة',           2),
    ('communication_pr',           'business_writing',         'Business writing',            'الكتابة المهنية',            1),
    ('data_bi',                    'analysis_reporting',       'Analysis & reporting',        'التحليل والتقارير',          1),
    ('data_bi',                    'forecasting',              'Forecasting',                 'التنبؤ',                     2),
    ('finance_accounting',         'financial_analysis',       'Financial analysis',          'التحليل المالي',             1),
    ('business_development_sales', 'prospecting',              'Prospecting & qualification', 'البحث عن العملاء وتأهيلهم',  1),
    ('business_development_sales', 'proposals',                'Proposals',                   'العروض',                     2),
    ('business_development_sales', 'customer_success',         'Customer success & support',  'نجاح العملاء والدعم',        3),
    ('marketing_growth',           'market_research',          'Market research',             'أبحاث السوق',                1),
    ('marketing_growth',           'positioning',              'Positioning',                 'التموضع',                    2),
    ('project_operations',         'quality_assurance',        'Quality assurance',           'ضمان الجودة',                1)
  ) AS c(parent, key, name, name_ar, sort)
  JOIN skill_domains d ON d.key = c.parent;

-- ───────── Skills: L1 metadata, lifecycle, discovery index ─────────
ALTER TABLE skills
  ADD COLUMN domain_id      uuid REFERENCES skill_domains(id) ON DELETE SET NULL,
  ADD COLUMN summary        text NOT NULL DEFAULT '',
  ADD COLUMN keywords       text[] NOT NULL DEFAULT '{}',
  ADD COLUMN i18n           jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Existing rows and legacy inserts default to 'active' so current behaviour is unchanged.
  ADD COLUMN lifecycle      text NOT NULL DEFAULT 'active'
    CHECK (lifecycle IN ('draft','validation','testing','review','approved','active','deprecated')),
  ADD COLUMN enabled        boolean NOT NULL DEFAULT true,
  ADD COLUMN classification text NOT NULL DEFAULT 'internal' CHECK (classification IN ('public','internal','confidential','restricted')),
  ADD COLUMN source         jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN active_version int,
  ADD COLUMN tsv            tsvector,
  ADD COLUMN embedding      vector(1024),
  ADD COLUMN embedding_model text,
  ADD COLUMN embedded_hash  text;

CREATE FUNCTION skills_tsv_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.tsv :=
    setweight(to_tsvector('simple', coalesce(NEW.name, '') || ' ' || coalesce(NEW.name_ar, '') || ' ' || replace(coalesce(NEW.key, ''), '_', ' ')), 'A') ||
    setweight(to_tsvector('simple', array_to_string(coalesce(NEW.keywords, '{}'), ' ')), 'A') ||
    setweight(to_tsvector('simple', coalesce(NEW.summary, '')), 'B') ||
    setweight(to_tsvector('simple', coalesce(NEW.description, '') || ' ' || coalesce(NEW.category, '')), 'C') ||
    setweight(to_tsvector('simple', coalesce((SELECT string_agg(v->>'name' || ' ' || coalesce(v->>'summary', ''), ' ') FROM jsonb_each(NEW.i18n) AS e(k, v)), '')), 'B');
  RETURN NEW;
END $$;
CREATE TRIGGER skills_tsv_trg BEFORE INSERT OR UPDATE ON skills FOR EACH ROW EXECUTE FUNCTION skills_tsv_update();

CREATE INDEX skills_tsv_idx ON skills USING gin (tsv);
CREATE INDEX skills_keywords_idx ON skills USING gin (keywords);
CREATE INDEX skills_depends_idx ON skills USING gin (depends_on);
CREATE INDEX skills_domain_idx ON skills(domain_id);
CREATE INDEX skills_lifecycle_idx ON skills(workspace_id, lifecycle, enabled);
CREATE INDEX skills_embedding_idx ON skills USING hnsw (embedding vector_cosine_ops);

-- ───────── Versions: full content, integrity, stage ─────────
ALTER TABLE skill_versions ALTER COLUMN definition DROP NOT NULL;
ALTER TABLE skill_versions
  ADD COLUMN content      jsonb,
  ADD COLUMN content_hash text,
  ADD COLUMN change_note  text,
  ADD COLUMN validation   jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN stage        text NOT NULL DEFAULT 'draft'
    CHECK (stage IN ('draft','validation','testing','review','approved','active','deprecated','superseded','rejected'));
UPDATE skill_versions SET stage = CASE status WHEN 'published' THEN 'active' WHEN 'superseded' THEN 'superseded' ELSE 'draft' END;

-- ───────── Resources (L3) ─────────
CREATE TABLE skill_resources (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,       -- NULL = global library
  version_id   uuid NOT NULL REFERENCES skill_versions(id) ON DELETE CASCADE,
  path         text NOT NULL CHECK (path ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$' AND path !~ '\.\.'),
  kind         text NOT NULL CHECK (kind IN ('template','reference','example','schema','asset')),
  media_type   text NOT NULL,
  text_content text,
  content      bytea,
  sha256       text NOT NULL,
  size_bytes   int NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((text_content IS NULL) <> (content IS NULL)),
  UNIQUE (version_id, path)
);
CREATE INDEX skill_resources_ws_idx ON skill_resources(workspace_id);

-- ───────── Backfill existing skills ─────────
UPDATE skills s SET
  summary = left(s.description, 300),
  active_version = s.published_version,
  domain_id = (SELECT id FROM skill_domains WHERE key = CASE s.category
      WHEN 'research'   THEN 'research_intelligence'
      WHEN 'documents'  THEN 'productivity_admin'
      WHEN 'writing'    THEN 'communication_pr'
      WHEN 'analytics'  THEN 'data_bi'
      WHEN 'business'   THEN 'business_development_sales'
      WHEN 'marketing'  THEN 'marketing_growth'
      WHEN 'operations' THEN 'project_operations'
      WHEN 'support'    THEN 'business_development_sales'
      WHEN 'quality'    THEN 'project_operations'
      ELSE 'productivity_admin' END);

-- Content snapshot of a skill row (shape: src/lib/skills/library-schema.ts SkillContent).
CREATE FUNCTION pg_temp.skill_content(s skills) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'name', s.name, 'nameAr', s.name_ar, 'summary', s.summary, 'description', s.description, 'keywords', to_jsonb(s.keywords),
    'domainKey', (SELECT key FROM skill_domains WHERE id = s.domain_id), 'instructions', s.instructions, 'methodology', '',
    'examples', '[]'::jsonb, 'evaluationCriteria', '[]'::jsonb, 'requiredTools', to_jsonb(s.required_tools),
    'dependencies', (SELECT coalesce(jsonb_agg(jsonb_build_object('key', d, 'required', true)), '[]'::jsonb) FROM unnest(s.depends_on) d),
    'requiredCapabilities', '[]'::jsonb, 'requiredClearance', 'internal', 'outputFormat', '', 'references', '[]'::jsonb,
    'i18n', '{}'::jsonb, 'classification', s.classification)
$$;

-- Skills with executable versions: every version carries the current content.
UPDATE skill_versions v SET content = pg_temp.skill_content(s)
  FROM skills s WHERE v.content IS NULL AND v.workspace_id IS NOT DISTINCT FROM s.workspace_id AND v.skill_key = s.key;

-- Global instruction-only skills: version 1, active. (Workspace skills keep their existing version numbering, which
-- the executable-skill workflow owns; the library reads their content from the skill row until they are versioned.)
INSERT INTO skill_versions(workspace_id, skill_key, version, status, stage, definition, content, published_at, change_note)
SELECT s.workspace_id, s.key, 1, 'published', 'active', NULL, pg_temp.skill_content(s), now(), 'Imported into the skills library'
  FROM skills s
 WHERE s.workspace_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM skill_versions v WHERE v.workspace_id IS NULL AND v.skill_key = s.key);
UPDATE skills SET active_version = 1 WHERE workspace_id IS NULL AND active_version IS NULL AND NOT executable;

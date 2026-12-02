# Nexus Skills Intelligence Platform (NSIP): Phase 1 audit and implementation plan

**Status:** for review. No production code has been changed. Branch: `feature/skills-intelligence` (based on `main` at `a3def01`).

**Owner decision already given:** skills are a *backend* capability. Customers never see, browse, or manage skills. Agents find and use them automatically. Skills are managed only by the platform owner.

---

## 1. Audit findings

### 1.1 A skills system already exists (extend it, do not duplicate it)

| Piece | Where | What it does today |
|---|---|---|
| `skills` table | `005_dynamic_agents.sql:69` | Key, name / `name_ar`, description, `category`, `instructions`, `required_tools[]`, `depends_on[]`. A row with `workspace_id NULL` is a built-in skill. |
| `agent_skills` | `005:87` | Manual assignment of a skill to an agent, with a `mandatory` flag. |
| `skill_versions` | `012_executable_skills.sql` | Immutable versions (`draft → published → superseded`), with a `definition` jsonb (typed inputs/outputs, procedure, required tools, clearance, test cases). |
| `skill_runs` | `012` | Every execution: input, output, status (`succeeded` / `invalid` / `failed` / `blocked`), issues, duration. No tokens or cost. |
| Engine | `src/lib/skills/store.ts` | `runSkill` (permission check, input validation, structured-output call, output validation, redacted run record); `runTests`; `publishVersion` (publishes only if every test passes); `skillMetrics`. |
| Agent integration | `src/lib/agents/runtime.ts:75` `compileAgent` | Pastes **every assigned skill's full instructions into the system prompt**, and adds the `use_skill` tool when the agent has an executable skill. |
| Built-in content | `agents/catalog.ts` (22 instruction skills), `skills/builtin.ts` (3 executable skills) | Seeded once per deployment. |
| Customer UI | `/skills/[key]` (Skill Studio), the Agent Management **Skills** tab, and the skill picker in the agent builder | Customers can see, create, edit, test and publish skills. **This conflicts with the "backend only" decision.** |

**What is missing compared with the blueprint:**
- No discovery. Skills reach an agent only through manual assignment.
- No progressive loading. Full instructions are always inlined.
- No domains or hierarchy. `category` is a free-text string.
- No lifecycle beyond draft/published, no review step, and no rollback action.
- No import, generation, external acquisition or gap detection.
- No token or cost attribution per skill.
- No screening of skill text for prompt injection.
- No classification on skills.

### 1.2 Surrounding infrastructure to reuse

| Need | Existing component to reuse |
|---|---|
| Model calls, routing, fallback, budgets, usage and cost | `chat` / `chatJson` in `src/lib/ai/llm.ts`. These already check the emergency stop, account suspension and budgets, route across Anthropic, OpenAI and Google with fallback, and write `usage_records`. A call tagged with `ctx.purpose = "skill:<key>"` is already attributable to its skill. |
| "Token Intelligence" | No separate engine exists. Its role is filled by the **runtime optimizer** (`src/lib/optimizer/*`: learned tier policy, decision cache, context compaction, savings ledger) plus `estimateTokens` / `truncateToTokens` / `estimateCostUsd` in `ai/models.ts`. NSIP plugs into these; it does not build a second engine. |
| Semantic search | The knowledge base's hybrid retrieval (`knowledge/search.ts`: pgvector HNSW 1024-d + Postgres full-text, combined with reciprocal-rank fusion). Voyage embeddings are optional, and search falls back to keyword-only when they're unavailable. |
| Learning | `src/lib/learning.ts`: `output_feedback`, `agentQuality`, `learningInsights` (recommendations only, never automatic), and lessons stored as `proposed` memory items that an admin approves. |
| Untrusted content | `wrapUntrusted`, `looksLikeInjection` (written but currently unused), `containsSecret` / `redactSecrets`, and `assertPublicUrl` / `safeFetch` (SSRF guard). |
| Execution | The durable task engine: leases, fenced checkpoints, retries with backoff, tier escalation on a quality retry, cancel/pause flags, at most 8 tool rounds per step, and at most 8 planned steps. |
| Platform admin | `/admin-panel`: owner-only, with environment-variable credentials and mandatory 2FA. `adminRoute`, `platformAudit` (append-only, hash-chained, reason required), and the existing **Models & tools** registry pattern (a platform switch that can only narrow, never widen, what workspaces can do). |
| Tenancy | Every query is scoped by `workspace_id` (there is no Postgres RLS). Global rows use `workspace_id IS NULL`. Data export and deletion lists live in `data-lifecycle.ts`. |

### 1.3 Constraints and conflicts found

1. **Customer-visible skill UI exists today.** It must be hidden (§3.1).
2. **There is no object storage.** Files are Postgres `bytea`, capped at 4 MB by Vercel's request-body limit (15 MB hard maximum). Skill resources fit inside this. Large packages would need Vercel Blob (§9, decision D5).
3. **There is no sandbox for executable code.** Vercel functions are not an isolation boundary for untrusted code (§7.4, decision D3).
4. **Admin-panel actions have no per-person identity.** The actor is always `admin-panel`. Platform audit entries therefore identify the panel, not a person.
5. **The approvals table is tied to tools and tasks** (`tool_name NOT NULL` with a foreign key). Skill reviews get their own small table that reuses the same patterns (hash-bound decision, conditional update).
6. **Skill instructions are placed in the system prompt unwrapped.** That is safe only because a person reviews them. Imported or generated text must therefore pass screening *and* human approval before any agent sees it.
7. **The other account is actively working on `main`.** Migration numbers (`031+`) and shared files (`runtime.ts`, `runner.ts`, `builtin.ts`) may conflict. I rebase before each pull request and renumber migrations if needed.
8. **The Anthropic account currently has no credits.** Every automated test runs against the real code path with a local fake of the provider API (the existing approach). A *live* end-to-end check needs credits. I will report that as pending rather than claim it passed.

---

## 2. Target architecture

```
                         ┌──────────────── /admin-panel → "Skills" (owner only, 2FA) ────────────────┐
                         │ Library · Domains · Factory · Review · Assignments · Testing · Analytics ·  │
                         │ Versions · Security · Configuration           (platformAudit on every change)│
                         └──────────────────────────────┬──────────────────────────────────────────────┘
                                                        │ adminRoute APIs (/api/admin/skills/*)
 ┌──────────────────────────────────────────────── src/lib/skills/ ──────────────────────────────────────┐
 │ library.ts      domains, skills, versions, resources, lifecycle transitions, rollback                   │
 │ discovery.ts    L1 metadata index → permission filter → hybrid rank (FTS + vector, RRF) → thresholds    │
 │ execution.ts    plan → dependency resolution → authorise → load L2/L3 → run (seq/parallel) → validate   │
 │ factory/        import.ts · generate.ts · acquire.ts · gaps.ts · screening.ts                           │
 │ intelligence.ts metrics, evaluations, recommendations (feeds learning.ts)                               │
 │ governance.ts   lifecycle state machine, reviews, access policy, integrity hashes                       │
 │ cache.ts        immutable-version definition cache + metadata generation counter                       │
 │ store.ts        (existing) runSkill / runTests / publishVersion, kept as the execution core             │
 └──────────────────────┬───────────────────────────────────┬──────────────────────────────────┬─────────┘
                        │                                   │                                  │
     agents/runtime.ts + runner.ts              tools: find_skills · load_skill ·       ai/llm.ts chat/chatJson
     (compact skill index in the prompt;        use_skill (extended)                    + optimizer (tiers, cache,
      mandatory skills still inlined)           — executor.ts choke point unchanged       budgets, usage_records)
```

**Design principles**
- **One library, two kinds of skill.**
  - *Instruction skills* hold a methodology that the agent loads into its own context and applies.
  - *Executable skills* have a typed contract and run in their own validated model call through the existing `runSkill`.
  - A skill can be both.
- **Platform-owned, workspace-scoped execution.** Global skills (`workspace_id NULL`) form the shared library. Every run, metric and cost is recorded against the workspace that used the skill, so tenant isolation is preserved.
- **Agents are never edited to gain skills.**
  - Any active skill is *discoverable* by any agent that already holds the skill's required tools and data clearance.
  - Admin rules can restrict or require skills by agent, department or template.
  - Skills **never grant** tools or permissions. Agents can't assign skills to themselves, and skill text can't change policy.
- **Deterministic first.** Discovery needs no model call: it uses full-text search, plus one embedding call when Voyage is configured. Model calls happen only to execute or to generate.

---

## 3. Decisions that shape the design

### 3.1 Backend only: what customers stop seeing
- **Hidden:**
  - the `/skills/[key]` Skill Studio (it returns 404 for customers),
  - the Agent Management **Skills** tab,
  - the skill picker and skill summary in the agent builder and profile.
- **Customer write APIs for skills are retired.** The `/api/skills*` create/edit/test/publish endpoints return 404, and the same functions move behind `/api/admin/skills/*`.
- **Internal skill names never appear in task traces, office events or the activity feed.** Steps where an agent used `find_skills`, `load_skill` or `use_skill` are shown generically, for example "Analysing…" or "Working". Agents are also told not to name internal skills in their answers.
- **Existing workspace-created custom skills keep working** for the agents they are assigned to. They become read-only from the customer's side and visible to the owner in the admin panel (decision D2).

### 3.2 Where skills are managed
- A new **Skills** section in `/admin-panel` (decision D1). It follows the existing panel's look and the Models & tools pattern.
- Every change requires a reason and writes a hash-chained `platformAudit` entry.

---

## 4. Data architecture (migration `031_skills_intelligence.sql`; additive, rollback SQL in the header)

**Existing tables extended (backward compatible)**
- `skills`:
  - `domain_id`
  - `keywords text[]`
  - `summary` (the L1 one-liner, at most 300 characters)
  - `i18n jsonb` (more languages beyond `name_ar`)
  - `lifecycle` (`draft | validation | testing | review | approved | active | deprecated`; existing published skills become `active`)
  - `enabled` (platform kill switch)
  - `classification`
  - `source jsonb` (author, origin, license, upstream ref)
  - `tsv` generated column (GIN index)
  - `embedding vector(1024)` (HNSW index)
  - `metadata_hash`
- `skill_versions`:
  - `content_hash` (sha256 integrity of the definition plus resources)
  - `change_note`
  - `validation jsonb` (screening and schema report)
  - `stage`, which follows the lifecycle; the existing `status` column is kept so current code keeps working.
  - The `definition` jsonb gains these optional fields: `methodology`, `instructions`, `examples`, `evaluationCriteria`, `requiredCapabilities` (tools / structured / vision / long context), `outputFormat`.
  - The existing schema keeps validating old definitions unchanged.
- `skill_runs`:
  - `input_tokens`, `output_tokens`, `cost_usd`, `model`, `tier`
  - `parent_run_id` and `depth` (for chaining), `discovery_score`
  - `quality_score`, `error_kind`
- `optimizer_observations`: adds `skill_key`, so the optimizer learns which model tier each skill needs.

**New tables**
- `skill_domains(id, parent_id, key, name, name_ar, description, sort, enabled)`. A self-referencing tree: domain → category → subcategory, with any depth allowed. Seeded with the 15 domains.
- `skill_resources(id, skill_version_id, path, kind template|reference|example|schema|module, media_type, content bytea, text_content, sha256, size_bytes)`. Holds L3 resources, unique by `(version, path)`, up to 4 MB each.
- `skill_dependencies(skill_id, depends_on_key, required bool, min_version)`. The existing `depends_on[]` array stays populated for compatibility.
- `skill_access_rules(id, skill_id, workspace_id NULL, target_kind agent|department|template|workspace, target_key, effect allow|deny|require)`. Restricts, requires or blocks skills, with no edits to the agents themselves.
- `skill_reviews(id, skill_version_id, from_stage, to_stage, decision, reason, report jsonb, actor, created_at)`. The append-only approval record.
- `skill_imports(id, source_type file|url|repo, source_ref, license, sha256, status, report jsonb, skill_id)`.
- `skill_generations(id, brief, result_version_id, status, cost_usd)`.
- `skill_gap_signals(id, workspace_id, query_hash, query_excerpt, task_id, best_score, created_at)`.
- `skill_recommendations(id, skill_id NULL, kind improve|consolidate|new|deprecate|reselect, evidence jsonb, status proposed|accepted|dismissed)`.
- `skill_evaluations(id, run_id, evaluator test|judge|user, score, criteria jsonb)`.

**Rules for the new tables**
- Workspace-scoped rows use `ON DELETE CASCADE`, so workspace purge removes them.
- Every table is added to the data-export or not-exported list in `data-lifecycle.ts`.
- Every table has an index that starts with `workspace_id` (or `skill_id`).
- Usage attribution reuses `usage_records.purpose = 'skill:<key>'`, so there is no duplicate usage table.

---

## 5. Discovery engine (`discovery.ts`)

1. **Candidate filter (SQL, no model call).** Only skills that pass every check below are candidates:
   - the skill is `active` and `enabled`, and its domain is enabled,
   - the workspace hasn't opted out,
   - no access rule denies it to this agent,
   - the agent already has every required tool and the required data clearance,
   - its required capabilities are supported by the model the router would pick.
2. **Ranking.**
   - Full-text search over name, summary, keywords and domain (Arabic and English), plus vector similarity of the step's intent when Voyage embeddings are configured.
   - The two are fused with RRF. The fusion code is lifted out of `knowledge/search.ts` into a shared helper.
   - Small boosts: domain match with the agent's department, success rate, and an explicit `require` rule.
3. **Thresholds.**
   - Score ≥ `autoSelect` (default 0.55): the skill is offered in the agent's skill index.
   - Score between `suggest` (0.35) and `autoSelect`: available only when the agent explicitly calls `find_skills`.
   - Score below `suggest`: never shown. The miss is logged as a gap signal.
   - At most 6 skills are auto-offered per step.
4. **Progressive loading.**
   - **L1** is name, summary and key: about 25–40 tokens per skill. This goes into the agent's prompt as a compact index.
   - **L2** is the full definition, loaded by `load_skill(key)`.
   - **L3** is a resource, loaded by `load_skill(key, resource)`.
   - Mandatory assigned skills stay inlined exactly as today, so existing agent behaviour is unchanged.

## 6. Execution engine (`execution.ts`)

**Lifecycle** (the blueprint's 14 steps):
1. The step arrives from the existing engine.
2. Discovery produces the L1 index.
3. The agent selects a skill, or `require` rules select one.
4. The authorisation check runs. It is repeated on every load and run, not just at discovery.
5. The dependency graph is built: topological order, cycle detection, maximum depth 3.
6. L2/L3 content is loaded within the token budget (§8).
7. The model tier is chosen per skill by the optimizer.
8. The skill runs through `chat`/`chatJson`, so budgets, fallback and usage recording all apply.
9. The output is checked against the contract and the evaluation criteria.
10. A `skill_runs` row is written with tokens, cost, model and score.
11. The result is returned.

**Multi-skill plans**
- `use_skill` accepts either one skill or a small plan: `steps[]` with `after` dependencies.
- Independent steps run in parallel with `Promise.all`, capped at the workspace's `maxParallelSteps`. Dependent steps run in order, and an upstream output is passed to the next skill as untrusted data.

**Safety limits**
- **Loop prevention.** Skills can't call skills (only an agent can start a skill run). Chains are at most 3 deep, a step can make at most 8 skill runs, and the existing limit of 8 tool rounds stays.
- **Retries.** One controlled retry on invalid output, escalated one model tier (reusing the optimizer's `escalate`). Provider retries and fallback stay in `chat`. Account errors (no credits, bad key) are never retried.
- **Timeouts and cancellation.**
  - Each run has its own timeout, which defaults to the provider timeout.
  - The task's `cancel_requested` flag is checked between skill steps.
  - The step lease and its fencing still apply, so a cancelled or taken-over step stops cleanly.
- **Chaining authorisation.** Every skill in a plan is authorised against the *calling agent*. A dependency the agent isn't permitted to run blocks the whole plan with a clear reason ("missing dependency" or "not permitted"). It is never skipped silently.

## 7. Skills Factory (`factory/`)

All factory output is a **draft**. Nothing reaches agents without screening, passing tests and owner approval.

1. **Import** (A):
   - Accepted inputs: a `SKILL.md` with frontmatter (the common agent-skill format), NSIP JSON, or a `.zip` package up to 4 MB (the existing zip-bomb guards apply).
   - Steps: parse, extract metadata, check the schema, screen the content (below), detect duplicates, save as a draft version with resources.
   - **Duplicate detection:** an exact match by `content_hash`, plus a near match by name, keywords and embedding similarity of 0.92 or more. A near match is offered as a "new version of X?" choice rather than created as a new skill.
2. **AI generation** (B):
   - The owner describes a capability. `chatJson` (advanced tier, structured output) produces a complete definition, including test cases and evaluation criteria.
   - The result is screened and saved as a draft. Its cost is recorded in `skill_generations`.
3. **External acquisition** (C):
   - Fetching is allowed only from **owner-approved sources** (a list in configuration), through `safeFetch` / `assertPublicUrl`.
   - The commit, tag or hash is pinned, and the license is detected and stored.
   - Unknown or restrictive licenses are flagged.
   - Content never executes and goes through the same screening and approval as an import.
4. **Gap detection** (D):
   - Discovery misses and low-score selections on steps that failed or got negative feedback are recorded as gap signals.
   - A daily cron groups similar signals by embedding or keywords.
   - It proposes `new` skill recommendations with evidence, and the owner can turn one into a generation brief in one click. **Nothing is published automatically.**

**Screening** (`screening.ts`), applied to every imported or generated text:
- `looksLikeInjection`, extended with policy-override phrases (for example "ignore previous", "you are now", "reveal the system prompt").
- `containsSecret`.
- Tool names must exist in the tool registry. A skill that asks for a tool the platform doesn't have is rejected.
- Size limits.
- URL and exfiltration patterns.
- Executable modules are refused until D3 is decided.

The screening report is stored on the version and shown during review.

**Executable code modules.** There's no safe sandbox on Vercel today. I recommend **deferring** code modules: skills stay declarative (instructions, schemas, templates), and any computation goes through existing governed tools such as `analyze_spreadsheet`. If code modules are required, the safe route is an isolated runtime such as Vercel Sandbox or a separate worker, with no network or secrets and strict CPU, memory and time limits. That route is a separate phase with its own cost.

## 8. Token Intelligence integration

- **Measured.** Every L1 index, L2 load and L3 load is token-estimated with `estimateTokens`. The figures are recorded on the step checkpoint and rolled up per skill.
- **Budgets.**
  - Default per-step skill context budget: 6k tokens (configurable per workspace by the platform owner).
  - A load that would exceed the budget returns a summary plus a note instead of the full text.
  - Each skill run passes through the existing USD budgets in `enforceBudgets`.
  - Skill-level cost comes from the new `skill_runs` columns. No new budget engine is built.
- **Cached.** Versions are immutable, so an L2/L3 cache keyed by `(version_id, content_hash)` never goes stale. The metadata index is invalidated by a generation counter that increases on any lifecycle change, so other server instances pick it up within seconds.
- **Prompt caching.** The skill index is placed after the stable part of the system prompt and sorted deterministically, so provider prompt caching keeps hitting. Mandatory inlined skills stay in the stable prefix.
- **Fewer calls.**
  - Discovery is SQL-only (plus one embedding call when available).
  - Skill output is not cached when it depends on user data.
  - Evaluation calls ("judge") are sampled: on demand plus a small configurable percentage, 0% by default.

## 9. Intelligence, learning and governance

- **Metrics per skill** (by version, agent and model): executions, success/invalid/failed/blocked, duration, input/output tokens, actual cost, quality score, user feedback, and failure reasons. These come from `skill_runs`, plus `output_feedback` joined through the step.
- **Recommendations.**
  - `learningInsights` is extended with skill insights: low success, rising cost, duplicate overlap (embedding similarity between active skills), a dependency that often fails, and wrong selections (a skill was chosen but the step failed or got a -1 rating).
  - Each recommendation needs a minimum sample size (at least 8 runs). A single execution never triggers anything.
  - Improvement proposals become **draft versions** that go through normal review. There is no second learning engine; this extends `learning.ts` and the optimizer.
- **Lifecycle state machine** (`governance.ts`):
  - `DRAFT → VALIDATION` (automatic schema and screening check) `→ TESTING` (test cases must pass) `→ REVIEW` (owner reads the report) `→ APPROVED → ACTIVE` (published and discoverable) `→ DEPRECATED` (no longer discoverable, still runnable for pinned uses during a grace period).
  - Every transition writes `skill_reviews` and `platformAudit`.
  - **Rollback** re-activates an earlier immutable version. Its test results must still be on record, otherwise the tests are re-run first.
- **Integrity.** `content_hash` is checked on every L2/L3 load. A mismatch blocks the run and raises an alert.

## 10. Testing plan (acceptance items 1–25)

Tests run against real Postgres with pgvector, the real migrations, and the real code paths: the agent runner, the tool executor, the optimizer and the learning module. AI calls go through the **real provider SDK path** against the local fake Anthropic API already used in `tests/claude-provider.test.ts`, or the deterministic test model where the provider is not under test.

Planned test files:

| File | Covers items |
|---|---|
| `skills-library` | 1, 2, 20 |
| `skills-factory` | 3, 4, 22 |
| `skills-governance` | 5, 15 |
| `skills-discovery` | 6, 7, 16 |
| `skills-execution` | 8–13, 18, 19 |
| `skills-access` | 14, 21 |
| `skills-tokens` | 17 |
| `skills-integration` | 23–25 (existing agents, providers, learning) |

The Playwright end-to-end suite adds:
- the admin-panel Skills flows,
- a check that a customer session sees **no** skill UI and gets 404 from the skills APIs.

The whole existing suite (unit and end-to-end) must stay green in every phase.

**Live provider check.** One end-to-end task with real Claude, once credits are added. It is reported separately and never claimed as passed beforehand.

## 11. Phases (each phase = one pull request into `main`, reviewed before the next starts)

| Phase | Delivers | Depends on |
|---|---|---|
| 2: Library and data | Migration 031, domains seeded, extended definition schema, `library.ts`, migration of existing skills to `active`, export/deletion lists | Approval of this plan |
| 3: Discovery | L1 index (FTS plus optional vectors), shared RRF helper, permission filter, thresholds, `find_skills` / `load_skill` tools, compact index in agents (mandatory skills unchanged) | 2 |
| 4: Execution | Plans, dependencies, parallelism, retries/escalation, timeouts, cancellation, loop limits, token/cost columns, per-skill tier learning | 2, 3 |
| 5: Factory | Import, screening, duplicate detection, AI generation, approved-source acquisition, gap signals and daily grouping | 2 (and 3 for gaps) |
| 6: Governance and admin | Lifecycle state machine, reviews, rollback, access rules, Admin Panel → Skills (all 11 sections), hiding the customer skill UI, generic trace events | 2–5 |
| 7: Intelligence | Metrics, evaluations, recommendations into `learningInsights`, duplicate consolidation | 4, 6 |
| 8: Tokens and learning | Context budgets, caches and invalidation, prompt-cache placement, savings in the optimizer report | 3, 4 |
| 9: Hardening | Full acceptance suite, tenant-isolation and security tests, performance check of discovery at 10k skills, docs | all |

After each phase I report: what was implemented, the files changed, the database changes, test results, open issues, security findings, and what the next phase depends on.

## 12. Decisions needed from the owner

| # | Decision | Recommendation |
|---|---|---|
| D1 | Where skills are managed | **A Skills section inside `/admin-panel`** (owner only, 2FA). The alternative is no UI at all, managed only through the API and Claude sessions. |
| D2 | Existing customer-created custom skills | **Keep them running for their agents, read-only for customers, visible to the owner.** The alternative is to promote them into the global library, or to retire them. |
| D3 | Executable code modules | **Defer.** Skills stay declarative and computation goes through existing tools. The alternative is an isolated sandbox runtime as a separate phase, with extra infrastructure cost. |
| D4 | Discovery scope | **Any active skill is usable by any agent that already has its tools and clearance**, with admin allow/deny/require rules. The alternative is that only explicitly assigned skills are usable. |
| D5 | Large skill resources | **Postgres for now (up to 4 MB per file).** Add Vercel Blob later if packages grow. |
| D6 | External sources | **Start with none**: import by file only, and add approved repositories one at a time. |

---

## Phase log

### Phase 2: Skills Library and data (branch `feature/skills-intelligence`)

**Implemented**
- **Migration `031_skills_library.sql`** (additive, manual rollback in its header):
  - `skill_domains`: the tree, with 15 domains and 15 categories seeded in English and Arabic.
  - New columns on `skills`: domain, summary, keywords, translations, lifecycle, kill switch, classification, source, active version, and a weighted full-text search document kept up to date by a trigger. Also a `vector(1024)` embedding column with an HNSW index, which Phase 3 will fill.
  - New columns on `skill_versions`: full content, integrity hash, change note, validation report and stage. `definition` (the executable contract) is now optional.
  - `skill_resources`: L3 files with sha256 hashes, at most 4 MB each, path-validated by a CHECK constraint.
  - Backfill: every existing skill becomes `active` in a domain mapped from its old category. Every global skill gets an active v1 that holds its content.
- **`src/lib/skills/library-schema.ts`**: the content model with every field from blueprint §3. It covers multilingual text, examples, evaluation criteria, dependencies with optional minimum versions, required tools and model capabilities, clearance, references and output format.
- **`src/lib/skills/library.ts`**:
  - Domains: create, update, move (no cycles, at most 4 levels), disable, and delete (only empty, owner-created domains).
  - Skills: create as a draft, then save versions. A draft is edited in place; a released version is immutable and the next edit opens a new draft.
  - `activateVersion`, which is also how rollback works. It checks the integrity hash first, then copies the version into the `skills` row that agents read.
  - Kill switch.
  - L1 metadata, L2 version detail and L3 resources (integrity-checked on read).
  - Version history and field-level comparison of two versions.
  - Search (English and Arabic), domain-subtree filter, sort and pagination.
  - Validation: tools must exist, the domain must exist, dependencies must exist and meet any minimum version, a skill can't depend on itself, and executable contracts are checked.
  - Audit: global changes require a reason and write to the hash-chained platform audit log; workspace changes write to that workspace's audit log.
- **Built-in sync** (`syncBuiltinLibrary`): places all 25 built-in skills in their categories, adds English and Arabic discovery keywords (`taxonomy.ts`), and keeps their v1 content and hash in step with the release. It is idempotent and writes only what changed.
- **Compatibility with existing code**:
  - Agents (`loadSkills`) and the agent-management skill list now ignore skills that are not `active` or are switched off. Every existing skill is `active`, so current agents are unaffected.
  - The existing executable-skill publish path keeps the library in step: it sets the active version and stage and fills in the content.
  - `invalidateRuntime()` with no workspace clears every compiled agent; this is used when a global skill changes.
  - Workspace data export includes `skill_resources`. It leaves out the derived `embedding` and `tsv` columns of `skills`.

**Deviations from the plan (and why)**
- **Later-phase tables move to later migrations.** Access rules, reviews, imports, generations, gap signals, recommendations, evaluations, the token and cost columns on `skill_runs`, and `optimizer_observations.skill_key` each arrive with the phase that uses them. This keeps every pull request small and reviewable.
- **There is no separate `skill_dependencies` table.** Dependencies, including optional ones and minimum versions, live in each version's content. The required keys are mirrored in the existing `skills.depends_on` column, which now has a GIN index for "who depends on X" lookups. This avoids storing the same fact twice.
- **Built-in skills are versioned by the platform release.** Their single v1 is updated in place on deploy, and git holds their history. They can't be edited through the library; an owner who wants a variant creates a new skill.
- **Workspace instruction skills created in Agent Management keep their old version numbering.** That numbering belongs to the existing executable-skill workflow, and changing it broke 3 existing tests. Until such a skill is versioned, the library reads it from the skill row as an implicit "version 0".
- **Disabling a domain hides its skills from discovery (Phase 3), not from agents that were explicitly assigned them.** The skill-level kill switch hides a skill everywhere.

**Tests**
- New `tests/skills-library.test.ts` has 14 tests against real Postgres with pgvector and the real agent runtime. It covers:
  - built-in placement and hashing,
  - the domain tree, cycle and depth limits,
  - the reason requirement and platform audit entries,
  - draft invisibility to agents,
  - editing, activation and rollback with the exact audit trail,
  - invalid content and dependency minimum versions,
  - the kill switch,
  - an executable library skill run through the existing `runSkill`,
  - resources: integrity, path traversal, the 4 MB cap, draft-only changes and tamper detection,
  - Arabic search, domain filter and pagination,
  - tenant isolation between two workspaces, plus global/workspace key clashes,
  - legacy workspace skills.
- **Full unit and integration suite:** 51 files, 442 tests, all passing.
- **Production build:** passing.
- **End-to-end suite (Playwright, all 14 projects):** 53 passed.
- **Upgrade check on a populated database:** a database at migration 030 was seeded with built-in, workspace, instruction and executable skills (including a published v1 plus a draft v2), then upgraded to 031. Every skill stayed `active` and was placed in a domain, version numbers were preserved, and global skills received content.

**Security notes**
- The library does not authorise callers itself. Every entry point added in Phase 6 must authorise first: the owner-only admin panel for global skills, and the existing workspace roles for workspace skills.
- No new HTTP route exposes the library yet, so nothing new is reachable by customers.
- Skill text is not yet screened for prompt injection; that arrives in Phase 5. Until then the only way to write library content is through code and tests.
- Resource paths are validated in both the application and the database. Content is hashed, verified on every read, and verified again before a version is activated.

**Next-phase dependencies (Phase 3: discovery)**
- The `skills.tsv` and `skills.embedding` columns, keywords and domain placement are in place.
- Phase 3 adds: the embedding job (Voyage, optional), a shared RRF helper lifted out of `knowledge/search.ts`, the permission filter, thresholds, the `find_skills` and `load_skill` tools, and the compact skill index in agent prompts.

### Phase 3: Skill Discovery Engine (branch `feature/skills-intelligence`)

**Implemented**
- **Migration `032_skill_discovery.sql`** (additive, manual rollback in its header):
  - `skills.required_clearance` and `skills.required_capabilities`, backfilled from each active version. Discovery can therefore filter by clearance without loading definitions.
  - `skill_gap_signals`, a workspace-scoped table with a redacted, truncated excerpt and at most one signal per step.
  - Search document v2: Arabic is normalised the same way as queries (alef/yaa forms unified, ال/وال/بال/لل prefixes removed), so "المناقصات" finds "مناقصة".
- **`src/lib/skills/discovery.ts`**, which makes no model call:
  - **Query analysis:** light, deterministic English and Arabic stemming, plus English and Arabic stopwords.
  - **Candidates:** a full-text search over L1 metadata (weighted name/keywords → summary → description), plus pgvector similarity when embeddings are configured (one query embedding, cached for 10 minutes).
  - **Permission filter:**
    - the skill is active and enabled, and no domain above it is disabled;
    - it belongs to the global library or to this workspace;
    - the agent already holds every required tool, and its clearance covers both the skill's required clearance and its classification;
    - the orchestrator never receives skills.
  - **Confidence:** 0–1, from where each query term matches. A term in the name or keywords counts 1, in the summary 0.5, in the description 0.25. One generic match scores about 0.49; two strong matches score at least 0.7. Semantic similarity raises the score when embeddings are present.
  - **Thresholds:** auto-offer at ≥ 0.55, explicit search at ≥ 0.35, at most 6 skills per step.
  - **Embeddings:** L1 metadata is embedded only when it changes (tracked by a hash), in batches, at most once a minute per instance. The cost is recorded as `skill_index` / `skill_discovery` usage. Without Voyage, discovery stays lexical.
- **Agents:**
  - Every specialist gets `find_skills` (returns L1), `load_skill` (returns L2, or one L3 resource; capped at about 6k tokens) and `use_skill`, unless its permissions restrict the "operations" category.
  - At the start of each step the runner adds the L1 skill index after the cacheable part of the system prompt. Skills already assigned and inlined are left out of the index.
  - The step checkpoint records which skills were offered and loaded, and the index's token count (input for Phase 7, selection accuracy).
- **Decision D4 is in effect:** `runSkill` and `load_skill` accept any skill the agent is equipped for, re-checked on every call.
  - `NEXUS_SKILL_DISCOVERY=off` switches discovery off platform-wide and restores "assigned skills only".
- **Gap signals** are recorded when a step has no candidate at or above 0.35, or when `find_skills` returns nothing. The excerpt is passed through `redactSecrets` and truncated to 300 characters.
- **Backend only (brought forward from Phase 6):** the three skills tools are marked `hidden`. They are left out of:
  - the tools page and agent tool usage,
  - task tool executions and per-step tool badges,
  - analytics,
  - the office agent card and the office activity feed,
  - the workspace audit view.

**Measured calibration** on the built-in library, lexical only:

| Request | Top result | Score |
|---|---|---|
| RFP requirements (EN) | `requirement_extraction` | 0.91 |
| Tender requirements (AR) | `tender_analysis` | 0.87 |
| Prospect scoring | `lead_qualification` | 0.74 |
| KPI digest | `kpi_digest` | 0.87 |
| Competitor pricing | `competitor_analysis` | 0.57 |
| Follow-up email (AR) | `email_drafting` | 0.74 |

Python code, a wedding menu, poem translation and a general-knowledge question in Arabic all scored 0. A single generic shared word scores about 0.49, enough for search but never auto-offered.

**Deviations from the plan**
- **Calibrated absolute scores instead of reciprocal-rank fusion.** RRF yields ranks only, and the plan's thresholds need an absolute confidence. The two retrieval lists are still merged, then scored on one calibrated scale.
- **Model-capability filtering is left to execution.** Discovery doesn't filter on `requiredCapabilities`, because the router already excludes models that lack tools or structured output when the skill runs. Vision and long-context capabilities are recorded but not enforced yet; the router has no data for them. This is listed as an open issue.
- **Workspace opt-out and admin allow/deny/require rules arrive in Phase 6** with access rules. Until then the controls are: the skill kill switch, disabling a domain, agent tools and clearance, and the platform switch.
- **The customer-visibility part of Phase 6 was brought forward.** Shipping discovery without it would have shown skill tool names to customers.

**Tests**
- New `tests/skills-discovery.test.ts` has 13 tests. It covers:
  - stemming;
  - relevance in English and Arabic, and rejection of unrelated requests;
  - L1-only results and the index size;
  - filtering by tools, clearance and classification;
  - drafts, disabled skills and disabled domain subtrees (an explicit assignment survives);
  - tenant isolation;
  - the platform switch;
  - L1/L2/L3 progressive loading through the real tool executor, and denial for an unequipped agent;
  - a real task in which the agent receives the index and loads the offered skill;
  - a step with no relevant skill, which gets no index and leaves a redacted gap signal;
  - D4 for executable skills;
  - embedding only on change, and hybrid scoring.
- Updated tests:
  - `skills.test.ts`: the "not assigned" block is now checked with discovery off, as intended under D4.
  - `agent-management.test.ts`: specialists get the skills tools, which are withheld when the "operations" category is restricted, and a skill still cannot grant its own tools.
- New end-to-end test `e2e/skills-hidden.spec.ts`: a real task in which an agent loads a skill, checked through the HTTP API of the production build. The task detail, tools, agent profile, analytics, audit view and office agent card are checked, and none of them mentions skills tooling.
- Full unit and integration suite: 52 files, 455 tests, all passing. Production build: passing.
- **End-to-end:** the first full run found a real bug. The audit-view filter for hidden tools also dropped audit entries that have no target (SQL three-valued logic), which hid entries such as "emergency stop engaged". Fixed with `coalesce(...)`; the `api` project passes again.
- **Full end-to-end suite after the fix:** all 15 projects, 54 passed (including the new `skills-hidden` project).
- **What the customer-visibility check covers:** it checks every platform-generated field. Text the model writes (answers and agent-to-agent messages) is excluded, because the deterministic test model pastes raw tool results into its answer. With a real model, keeping skill names out of the answer relies on the index instruction "never name them to the user". That is an instruction, not a filter; it is recorded as an open issue below.

**Security notes**
- Skill metadata and content are owner-authored (global library) or workspace-authored (that workspace only). Skill text is not yet screened for prompt injection; that arrives in Phase 5. Imported and generated content will be screened before it can be activated.
- `load_skill` re-checks access on every call, so an agent cannot load a skill it was not equipped for just by guessing its key.
- Gap excerpts are redacted and stay in the customer's workspace. Any cross-workspace analysis in Phase 5 will use aggregates only and respect `learning_consents`.

**Open issues**
- Agent-written answers are kept free of skill names by instruction only. A post-processing filter that removes skill keys from customer-visible text could be added in Phase 6 if you want a hard guarantee.
- Workspace data exports still contain raw `tool_executions` and `skill_runs` rows, which name skills. Hiding these from customers' own data exports is a Phase 6 decision.
- Vision and long-context capability checks need router support.

**Next phase (4: execution engine)** builds on `skillAccess`, `load_skill` and `use_skill`. It adds multi-skill plans, dependency resolution, parallelism, controlled retries with escalation, timeouts and cancellation, loop limits, and per-skill token and cost recording.

### Phase 4: Skill Execution Engine (branch `feature/skills-intelligence`)

**Implemented**
- **Migration `033_skill_execution.sql`** (additive, manual rollback in its header):
  - New telemetry columns on `skill_runs`: input and output tokens, actual cost, model, tier, attempts, failure kind, and plan grouping (`plan_id`, `plan_step`).
  - Two new outcomes: `skipped` and `cancelled`.
  - Indexes for counting runs per step and for reading a plan back.
- **`runSkill`** (`src/lib/skills/store.ts`), the single-run lifecycle:
  1. Loop limit: at most 8 runs per task step.
  2. Authorisation: assigned or equipped (D4); required tools and clearance.
  3. Dependency resolution.
  4. Cancellation check.
  5. Input validation.
  6. Structured model call through `chatJson`, which brings budgets, routing, fallback and usage records with it.
  7. Output validation.
  8. One controlled retry if the output breaks the contract: one tier higher, with the validation issues fed back.
  9. Telemetry: tokens and cost summed across attempts.

  Provider errors are not retried here, because the AI layer already retried recoverable errors and tried the fallback model, and account errors can't be fixed by retrying. Each run has a 90-second limit; the provider call may finish in the background, and its usage is still recorded.
- **`src/lib/skills/execution.ts`**:
  - `resolveDependencies`: required prerequisites are checked transitively (cycle-safe, depth 3). Each must exist, be active, meet its minimum version, and pass `skillAccess` for the calling agent. Optional prerequisites are reported, not enforced.
  - `runSkillPlan`: up to 6 steps, at most 3 dependent steps in a chain, `after` dependencies, and `inputFrom` mapping (`stepId` or `stepId.outputKey`, only from declared prerequisites).
    - Independent steps run in parallel waves, at most 3 at a time.
    - A step whose prerequisite did not succeed is skipped.
    - The task's cancel flag and the 200-second plan deadline are checked before each wave.
    - Every step is authorised against the calling agent, so a plan can never reach a skill the agent couldn't run directly. Skills never start skills.
- **`use_skill`** accepts either one skill or a `plan`, never both, and is validated. `load_skill` reports a skill's prerequisites and whether they are available to the agent.
- **`skillMetrics`** now includes token totals, actual cost, average cost per run and the retry count. Skipped and cancelled runs are excluded.

**Deviations from the plan**
- **Per-skill tier learning moves to Phase 8.** That's where the optimizer's observations get a skill dimension. Phase 4 starts every run at `standard` and escalates one tier on a contract failure.
- **There is no separate skill-level budget.** Every skill call already passes the workspace, department and agent USD budgets in `chatJson`, and per-skill spend is now measurable. Task-level token budgets come in Phase 8.

**Tests**
- New `tests/skills-execution.test.ts` has 12 tests. It covers:
  - telemetry per run, including attribution to `usage_records` as `skill:<key>`;
  - the retry with escalation (exactly 2 calls, never more);
  - the timeout and provider failure (no retry);
  - six concurrent runs;
  - dependencies: missing or inactive, not permitted, transitive, optional, minimum version, and a cycle;
  - plan validation: cycle, unknown reference, mapping, depth, size;
  - sequential plans with output→input mapping, and parallel plans (three 300 ms calls finish in under 800 ms);
  - skip-on-failure and per-step authorisation, with a partial result;
  - cancellation;
  - the per-step loop limit;
  - `use_skill` single runs and plans through the real tool executor.
- Full unit and integration suite: 56 files, 484 tests, all passing. This includes the other account's PR #20, merged into `main` in the meantime. Production build: passing.
- **End-to-end suite (all projects, including the other account's new ones):** 61 passed.

**Security notes**
- Plans cannot widen permissions. Each step and each prerequisite is authorised for the calling agent, and outputs passed between steps are wrapped as untrusted data in the next skill's input.
- The run limit per step and the plan size and depth limits bound how much work a single agent turn can trigger.

**Next phase (5: Skills Factory)**
- Import (`SKILL.md`, JSON, `.zip`), screening, duplicate detection, AI generation, approved-source acquisition, and grouping gap signals into recommendations.
- All factory output becomes drafts that pass through Phase 6 governance.

### Phase 5: Skills Factory (branch `feature/skills-factory`)

**Implemented**
- **Migration `034_skills_factory.sql`** (additive, manual rollback in its header) adds five tables:
  - `skill_sources`: owner-approved external sources; https prefixes only, starts empty (D6).
  - `skill_imports`: every import attempt, with its report and outcome.
  - `skill_generations`: every AI generation, with the brief, outcome, model, tokens and cost.
  - `skill_recommendations`: never applied automatically.
  - `skill_gap_runs`.
- **Parsing** (`factory/parse.ts`):
  - `SKILL.md`: a safe front-matter subset (nothing is evaluated). It reads name, Arabic name, description, keywords, domain, licence and required-tools. A long body is truncated in the instructions and attached in full as a resource. `allowed-tools` from other runtimes is ignored, with a note.
  - `skill.json`: the NSIP format, which can include an executable contract and resources.
  - `.zip` packages, with these guards:
    - at most 300 files and 20 MB unpacked, at most 4 MB per resource;
    - hidden and macOS metadata files are skipped;
    - resource kinds are inferred from folder names;
    - executable files are dropped with a note (D3);
    - the licence is taken from the LICENSE file.
- **Screening** (`factory/screening.ts`, deterministic, every finding explained):
  - **Block:**
    - prompt injection or policy override (English and Arabic);
    - prompt-structure tags;
    - credentials;
    - invisible or bidirectional control characters;
    - executable resources.
  - **Warn** (must be acknowledged before activation): external URLs, encoded blobs, high-risk tools (L3+), elevated clearance.
  - `activateVersion` now refuses a version whose screening verdict is `reject`, and requires `acknowledgeFindings` for `review`.
- **Import** (`factory/import.ts`), the pipeline shared by files, URLs and generation:
  1. Validate.
  2. Screen.
  3. Detect duplicates:
     - *identical* content hash: never imported again;
     - *same key*: allowed only as an explicit new version;
     - *similar*: the same name in English or Arabic, or overlapping names and descriptions; needs `allowSimilar`.
  4. Create a **draft** with its resources.
  5. Record the import and write an audit entry.
- **AI generation** (`factory/generate.ts`):
  - A structured-output brief → a complete skill: method, criteria, examples, and a typed contract with tests when it fits.
  - Generated output then goes through the same pipeline as an import.
  - Model, tokens and cost are recorded.
  - Global-library generation is billed to `NEXUS_PLATFORM_WORKSPACE_ID`, which must be set; otherwise generation returns a clear 503.
- **Acquisition** (`factory/acquire.ts`):
  - Fetches only under an enabled approved prefix, through the SSRF-guarded client (which now also returns raw bytes for packages).
  - Limits: 4 MB, 20-second timeout.
  - A redirect outside the approved source is refused.
  - The licence comes from the source or the file.
  - The result is imported as an `external` draft.
- **Gap detection** (`factory/gaps.ts`, plus a daily non-critical cron job `skill_gaps`):
  - Only workspaces whose current learning consent includes the new scope `capability_gaps` contribute.
  - Signals are grouped by shared core terms.
  - A recommendation carries counts, plus words shared by at least two requests. It never carries excerpts or single-request words such as names and places.
  - Re-analysis refreshes evidence without duplicating, and a dismissal is respected.
  - The owner can turn a recommendation into a generated draft, which marks it accepted.
- **Consent:** `capability_gaps` is accepted by the consent API and reported as `transmitting` when granted. **It is not shown in customer settings yet**; see "Decisions needed" below.
- Workspace exports now include `skill_imports` and `skill_generations`.

**Tests**
- New `tests/skills-factory.test.ts` has 14 tests. It covers:
  - front matter;
  - `SKILL.md`, JSON-with-contract and zip imports (resources, a dropped script, the licence);
  - malformed packages: not a zip, no manifest, too many files, wrong type;
  - five screening rejections (English and Arabic injection, a credential, hidden characters, prompt tags), with nothing created;
  - a review finding that blocks activation until acknowledged;
  - identical, same-key and similar duplicates, plus explicit new versions;
  - generation: billing workspace required, recording, an executable contract that runs, an injected generation rejected;
  - acquisition: not approved, invalid prefixes, a redirect outside the source, disabled, and an import with source and licence. The network is stubbed; the SSRF guard has its own tests.
  - gap analysis: no consent means no use; with consent there are counts and shared terms only (no names or places), refresh rather than duplicate, dismissal respected, and rate limiting;
  - clustering keeps unrelated topics apart;
  - a recommendation turned into a draft.
- Full unit and integration suite: 57 files, 498 tests, all passing. Production build: passing.
- **End-to-end suite (all projects):** 61 passed.

**Findings fixed during the phase**
- The first near-duplicate rule compared descriptions only. That flagged unrelated skills written from a common template, so names must now overlap too.
- Topic clustering compared each request to everything a group had accumulated. Requests with unique names then failed to join, so requests are now compared to the group's core terms.

**Notes**
- The other account added `031_admin_panel_enroll_gate.sql`, which shares the number 031 with `031_skills_library.sql`. This is harmless: migrations are tracked by full filename and apply in a stable order. No action is needed.
- All factory functions are backend-only. The owner-facing screens come in Phase 6.

**Decisions needed from the owner**
*(Owner decisions received: the wording below is approved; generation is billed to the owner's own workspace, selected in the admin panel in Phase 6; no external sources for now.)*

1. **Customer consent wording for `capability_gaps`.** Proposed English: *"Capability gaps: keywords shared by several of your requests that our assistants had no specialised method for, used to add new capabilities. Never your content or names."* (Arabic to match.) Until it's approved, no customer can opt in from the UI, so gap recommendations will only come from workspaces that grant consent through the API (for example your own).
2. **`NEXUS_PLATFORM_WORKSPACE_ID`.** Which workspace pays for generating skills for the global library? It must be set in Vercel before generation can work.
3. **Approved sources.** The list is empty (D6). Name any repositories you want approved.

### Phase 6: Governance, the Skills Intelligence Center, and backend-only skills (branch `feature/skills-governance`)

**Implemented**
- **Migration `035_skills_governance.sql`** (additive, manual rollback in its header) adds three tables:
  - `skill_reviews`: append-only, enforced by a trigger; workspace purge still cascades.
  - `skill_access_rules`: allow, deny or require, by workspace, agent or department, either platform-wide or for one workspace.
  - `platform_skill_settings`: a single row holding the billing workspace, the discovery switch and the thresholds.
- **Governance** (`src/lib/skills/governance.ts`) enforces the full lifecycle on the server:
  - Submitting a draft runs **validation**: the definition is re-checked and *all* content is re-screened, including content the owner wrote.
  - It then runs **testing**: every test case of an executable contract, billed to the platform workspace.
  - The version then moves to **review**. On failure it returns to draft with the report.
  - Approval requires acknowledging screening findings that need a person.
  - Only approved versions can be activated.
  - Rejection is final for that version.
  - Rollback restores a previously active version, and re-runs its tests first.
  - A skill can be deprecated and restored, and switched on or off.
  - Every step needs a reason and writes `skill_reviews` plus the platform audit log.
- **Access rules in discovery and execution:**
  - Deny always wins.
  - Allow rules limit a skill to the agents they match.
  - Require offers the skill to matching agents at the auto-offer level, even when the request doesn't mention it.
  - Rules never grant tools.
- **Settings:**
  - The admin-panel discovery switch works together with the `NEXUS_SKILL_DISCOVERY` hard override.
  - Thresholds and index size come from settings, validated so that search ≤ auto-offer.
  - The billing workspace for generation and library tests is chosen in Configuration (the owner's own workspace, per their decision), with `NEXUS_PLATFORM_WORKSPACE_ID` as a fallback.
- **Admin APIs:** 23 routes under `/api/admin/skills/**`. All are owner-only with 2FA, schema-validated and rate-limited; changes require a reason. Cross-workspace figures are aggregates and run metadata only, never skill inputs, outputs or request text.
- **Admin UI: the "Skills" section of `/admin-panel`**, about 520 strings in English and Arabic, RTL-ready, responsive. It covers all 11 required sections:
  - Overview, Library, Domains & Categories, Factory, Assignments, Dependencies, Testing Center, Performance Analytics, Security & Permissions, Configuration.
  - A skill page covering definition and editing, version control (history, compare, rollback), governance, tests, resources, assignments, usage and review history.
- **Backend only for customers:**
  - All `/api/skills/**` routes and the Skill Studio page return 404.
  - Removed from customer screens: the Agent Management Skills tab and the skill picker, summary, chips and validation messages in the builder and profile.
  - Customer agent, template, draft and onboarding APIs no longer contain skills (shared helper `src/lib/agents/customer-view.ts`). The "Skills you apply" section is removed from prompt previews.
  - Any `skills` field customers send is ignored, and existing assignments are preserved. A create uses the template's skills, or the AI draft's through an encrypted, workspace-bound draft token.
  - The customer audit view excludes `skill.*` events.
- **Consent:** the owner-approved "Capability gaps" option is now shown in Settings → Data (English and Arabic). Its wording does not mention skills.

**Tests**
- New `tests/skills-governance.test.ts` has 9 tests. It covers:
  - the full lifecycle, with the exact review trail and rollback, deprecate and restore;
  - failing tests and unsafe authored content returning to draft, and rejection being final;
  - acknowledgement of screening findings;
  - reasons being required, and append-only history;
  - deny, allow and require rules, scoped per workspace;
  - settings: the switch, thresholds, validation and billing;
  - read models that never contain customer text;
  - the dependency graph.
- New `tests/skills-customer-boundary.test.ts` has 8 tests against the real customer route handlers:
  - every skills route returns 404, and there is no skill data in agent, template or export responses;
  - customer PATCHes cannot change skill assignments;
  - creates from templates and drafts carry the right skills;
  - draft tokens are workspace-bound and tamper-proof.
- New `e2e/admin-skills.spec.ts` has 8 tests covering:
  - every tab, and a 401 after sign-out;
  - creating a skill in the form, including a server validation error;
  - submit → review → approve → activate, with badges, review history and the audit log;
  - a v2 draft and version comparison;
  - search and filters;
  - creating a category;
  - choosing the billing workspace and threshold validation;
  - a SKILL.md import;
  - the Arabic RTL view.
- `e2e/skills-hidden.spec.ts` is extended: skills API and page 404s, no skill data over HTTP, and the UI has no Skills tab.
- Full unit and integration suite: 59 files, 515 tests, all passing. Production build: passing.
- **End-to-end suite (all 18 projects, fresh database):** 70 passed.

**Findings fixed during the phase**
- The review history was sorted as text (id "10" before "9"). It is now sorted numerically.
- Two tests relied on data left behind by other test files (the billing setting, and library skills added later). They now isolate their state, and the discovery test asserts the actual guarantee: nothing is *auto-offered* for unrelated requests.

**Where skill information can still reach customers (decisions for the owner)**
1. **Text written by the model** (answers, draft rationales, agent messages) is kept free of skill names by instruction, not by a filter.
2. **The workspace data export** (`/api/workspaces/export`, the compliance export of *all* workspace data) still contains the skills tables and stored agent configurations.
3. **A customer edit that removes a tool needed by a mandatory skill** is refused with "This agent's built-in capabilities need these tools: …". Skills are never named, but customers can tell hidden capabilities exist.
4. **AI-draft creates need `NEXUS_ENCRYPTION_KEY`** for the draft token. Without it, agents created from drafts get no skills.

**Known limitations**
- The Testing Center shows results of runs started in the session; there is no cross-skill test history list yet.
- Library search uses full-text matching, so words in a key can also match other skills.

### Security baseline 2026-12-01: remediation (on the Phase 6 branch, before merge)

All findings in the Skills scope are fixed and verified. **P-7** (retention for skill-run content and gap excerpts) was assigned by the assessment to its author (Platform), so it is not done here; see the note at the end.

| Finding | Fix | Verified by |
|---|---|---|
| **S-1** Discovery doubled as authorization | Authorization is a separate step that runs before ranking (`authorize` in `discovery.ts`). A skill is authorized if it is assigned, matches an allow or require rule, is the workspace's own skill, or is a global skill the owner made **available to all**; a **deny rule always wins**. The agent must also be **equipped** (tools, clearance) for the run to execute. `runSkill` now authorizes assigned skills too: before, an assigned skill skipped the check, so a deny rule could not stop it. Each run records `skill_runs.authorized_by`. New `skills.availability` field: existing skills stay `all` (decision D4), and **new global skills start `restricted`** (staged rollout) until the owner chooses "Make available to all". | `tests/skills-security.test.ts` (authorization matrix: restricted, allow rule, assigned, deny beats assignment, discovery off); `e2e/admin-skills.spec.ts` (restricted, then available, with an audit entry) |
| **S-2** Zip bomb | Each package entry is decompressed as a stream and stopped when its **actual** bytes pass the per-file limit (4 MB) or the package budget (20 MB). Declared header sizes are only an early reject, never relied on. The manifest is capped at 1 MB and the LICENSE file at 256 KB. | A 120 MB file of zeros compressed to about 120 KB, with headers falsified to 1 KB, is not inflated; process memory grows by less than 60 MB. An oversized single file is skipped with a note. |
| **S-3** Source prefix matched sibling paths | Prefixes must end with `/`, enforced in the application and by a DB CHECK constraint. Matching ignores any prefix without a trailing slash, and non-conforming sources are disabled by migration 036. | A sibling-repository URL is refused with nothing fetched; the DB rejects a prefix without a slash. |
| **S-4** Single-tenant terms reached the owner | A recommendation needs signals from **at least 2 workspaces**, and a word surfaces only if requests from at least 2 **different** workspaces used it. Workspace, organization and agent names are always removed. | One workspace yields no recommendation. With two workspaces, only shared words surface: no codenames, places or company name. |
| **S-5** Screening lost on edit | Every save (create, edit, import, generation) re-screens the content and **keeps the strictest verdict**. Uploaded text resources are screened too. | An imported draft flagged for review still needs acknowledgement after an edit. An injection in authored text and a credential in an uploaded file both block activation and submission. |
| **S-6** `runSkill` failed open without an agent | Throws `agent_required` unless the call is a test or explicitly `trusted` (recorded as `authorized_by='trusted'`). | Unit test. |
| **S-8** Plan deadline computed once | Re-checked for every parallel wave. | Covered by the existing plan tests. |
| **P-6** Defence-in-depth filters | `workspace_id` added to the step run-count and task cancel lookups. | Covered by the existing execution tests. |
| **G-1** Platform costs could be billed to a customer | Only a workspace with `is_platform_internal` can be the billing workspace. The owner confirms it once in Configuration (audited). If the flag is later removed, billing stops rather than charging that workspace. | A customer workspace is refused (`not_platform_workspace`); confirming marks it and writes an audit entry; removing the flag stops billing. The e2e test requires ticking the confirmation. |
| **QA-1** Red, flaky unit gate | New global test skills now start restricted, so they no longer leak into other suites. Tests that need them make them available explicitly, and the discovery test asserts the real guarantee. | Full unit suite **3 runs in a row: 526/526 each**. |

**Release gate (this branch):**
- `tsc` clean; ESLint 0 errors.
- Vitest ×3 green (526/526).
- Migrations on an empty DB applied twice: 38 applied, then 0.
- `next build` passes.
- `npm audit --omit=dev`: unchanged (2 moderate via `exceljs` → `uuid`, no high or critical).

**Migration numbering (G-3):** this branch adds `035_skills_governance.sql` and `036_skills_hardening.sql`. Super Admin migrations must start from 037 or later.

**Not done here:**
- **P-7 (retention):** the assessment assigns it to its author (Platform). The tables involved are `skill_runs` (`input`/`output`) and `skill_gap_signals` (`query_excerpt`, which defaults to a 90-day maximum per the recommendation). I can implement it instead if preferred.
- **S-7:** moot, because customers can no longer author skills.

### Phase 7: Skills Intelligence and Evaluation (branch `feature/skills-evaluation`)

**Implemented**
- **Migration `037_skill_evaluation.sql`** (additive, manual rollback in its header):
  - `skill_step_usage`: per step and skill, whether it was offered, loaded and run, the step's outcome, and the customer's rating.
  - `skill_evaluations`: user and judge evidence (one user row per step and skill).
  - `skill_runs.quality_score`, backfilled from existing outcomes.
  - `skill_analysis_runs`.
- **Run quality** (`runQuality`):

  | Outcome | Score |
  |---|---|
  | Success on the first try | 1 |
  | Success after the controlled retry | 0.7 |
  | Output broke the contract | 0.3 |
  | Malformed model output | 0 |
  | Bad input, timeouts, provider or account errors, blocked, cancelled | not scored (says nothing about the skill) |
- **Evidence capture:**
  - The runner records, for every finished or quality-failed step, which skills were offered, loaded and run, and whether the step succeeded.
  - A customer's rating of a step, or of a whole task, becomes evidence for the skills that step **loaded or ran**. Skills that were only offered are never blamed. Changing a rating updates the evidence rather than adding to it.
- **Performance** (`skillPerformance`): runs, success rate, average quality, retries, cost and recent cost, customer positive rate, judge average, selection (offered vs. chosen), step success when used, and the number of workspaces. **Compatibility** (`skillCompatibility`) gives the same figures by agent and by model, plus failure kinds and the *names* of failing output fields.
- **Analysis** (`analyzePerformance`, daily cron `skill_performance`, plus "Analyse now"). Each finding has a minimum sample size and is never based on a single execution:

  | Kind | When |
  |---|---|
  | *improve* | success below 70% or quality below 0.6 over at least 8 runs; customer approval below 50% over at least 5 ratings; recent cost more than 1.5× the average |
  | *reselect* | offered at least 20 times but chosen less than 5% of the time; chosen at least 8 times while the step then failed 40% or more of the time |
  | *consolidate* | two active skills with overlapping names and descriptions |
  | *deprecate* | owner-created, at least 60 days old, and unused for 60 days (never built-ins) |

  Re-analysis refreshes evidence, and a dismissal is respected.
- **Improvement drafts** (`draftImprovement`): from an improve or reselect finding, the model proposes a revised summary, keywords, instructions, methodology and criteria, saved as a **new draft version**. It is re-screened on save and must pass submit, tests, review, approval and activation. Agents keep the active version until then.
- **Judge** (`judgeVersion`): runs a version's tests and scores their outputs against the skill's own evaluation criteria (0–1), billed to the platform workspace. **Customer runs are never sent for judging.**
- **Admin:**
  - APIs: `GET /api/admin/skills/performance`, `GET /api/admin/skills/:key/performance`, `POST /api/admin/skills/:key/evaluate`, recommendations `analyze_performance`, and a `draft_improvement` action.
  - UI: a new **Intelligence** tab (recommendations with Draft improvement / Accept / Dismiss, and quality and selection per skill), plus a **Quality** section on each skill page (summary, by agent, by model, failures, "Evaluate against criteria"), in English and Arabic. The Factory tab now lists only capability-gap suggestions.

**Privacy:** everything the owner sees is aggregated counts, rates and costs, plus field *names* of validation issues. Tests assert that run inputs never appear.

**Tests**
- New `tests/skills-evaluation.test.ts` has 7 tests. It covers:
  - quality mapping and stored scores;
  - per-step usage from a real task;
  - feedback updates without blaming offered-only skills;
  - aggregates with no content;
  - minimum sample size (7 runs give nothing, 8 give a recommendation), dismissal respected, rate limit;
  - reselect, consolidate and deprecate findings, with built-ins never deprecated;
  - an improvement that stays a draft (and is refused for gap recommendations);
  - judge scores billed to the platform workspace, with an error when the skill has no criteria.
- `e2e/admin-skills.spec.ts` adds a test for the Intelligence tab, "Analyse now" and the skill Quality section.
- Full unit suite: 533/533 **three runs in a row**.
- Production build: passes.
- **End-to-end suite (all projects, fresh database):** 71 passed.

### Phase 8: Token Intelligence and learning integration (branch `feature/skills-token-intelligence`)

This phase integrates with the **existing runtime optimizer** (tier policy, savings ledger) rather than building a second engine.

**Implemented**
- **Migration `038_skill_tokens.sql`** (additive, manual rollback in its header):
  - `skill_runs.start_tier`, backfilled.
  - `skill_step_usage.loaded_tokens`.
  - `platform_skill_settings.context_budget_tokens` (default 6000, range 1000–30000).
- **Provider-aware prompt caching:**
  - `ChatRequest.systemStableChars` marks the stable prefix of the system prompt.
  - The Anthropic adapter sends it as a cached block, followed by an uncached block for the per-step part (date, skill index, memory, document excerpts).
  - The agent runner passes the compiled agent prompt as the prefix. Previously any per-step change invalidated the whole cached system prompt.
  - Other providers receive the same text unchanged.
- **Per-skill tier learning:**
  - Skill runs no longer always start at `standard`. `chooseSkillTier` feeds the optimizer's own `decideTier` with this skill's first-attempt outcomes by start tier, aggregated across workspaces (counts only, last 90 days), and respects each workspace's optimizer mode (`auto` / `observe` / `off`).
  - A cheaper tier is used only once its Wilson lower bound meets the configured tier's success rate within 0.05, after at least 8 samples. Until then the cheaper tier is explored deterministically about 15% of the time.
  - A contract failure still escalates one tier.
  - Downgrades and explorations are written to `optimizer_events` (purpose `skill:<key>`), with the estimated saving per run.
- **Per-step context budget:**
  - `load_skill` checks how much skill content the step has already loaded.
  - It shortens a load that would exceed the budget: it keeps the method's core and drops examples and resource lists.
  - Once less than 200 tokens remain, it refuses further loads ("continue with the skills already loaded").
  - Every load is accounted per skill (`loaded_tokens`).
- **Definition cache:**
  - Released versions are cached in memory, keyed by version id *and* content hash, so a built-in updated by a release is never served stale.
  - Drafts are always read fresh.
  - Activation still verifies integrity against the database.
- **Savings ledger:** each step's compact skill index is compared with inlining the offered skills' full methods, and the difference is recorded as `compaction` / `skill_index` in `optimizer_events`. The Analytics tab shows tokens saved by the index and dollars saved by learned tiers.
- **Learning signal in discovery (bounded):**
  - From aggregated performance: quality, customer ratings, and how often a skill is chosen when offered. Each needs Phase 7's minimum samples.
  - It changes a skill's ranking score by at most ±0.05. It only re-orders candidates and never bypasses authorization, equipment checks or thresholds.
  - Cached for 10 minutes.
- **Admin:**
  - Configuration: a "Skill context budget per step" field.
  - Intelligence: a "Tokens per load" column.
  - Analytics: a savings line.
  - English and Arabic.

**What "Token Intelligence" covers now**
- Metadata (L1) without full instructions; full definitions (L2) and resources (L3) on demand.
- Unchanged definitions are not re-processed (definition cache, and a cached stable prompt prefix).
- Context consumption is estimated and budgeted per step.
- Token use and cost are tracked per skill and per run.
- Discovery makes no model call (one optional embedding).

**Tests**
- New `tests/skills-tokens.test.ts` has 7 tests. It covers:
  - the cached prefix split;
  - tier learning: needs statistical confidence, moves to `fast` once proven, records the downgrade saving, a real run records `start_tier=fast`, stays at `standard` when `fast` is worse, and respects optimizer mode `off`;
  - the context budget: shortens, accounts and finally refuses;
  - the definition cache: released versions hit, drafts never cache, a release-updated built-in is refetched;
  - index savings recorded in the ledger and reported;
  - the ranking signal: +0.05 for proven skills, −0.05 for weak ones, −0.03 for rarely chosen ones, always bounded.
- `tests/claude-provider.test.ts` gains a case showing the real request carries two system blocks with `cache_control` on the stable prefix only.
- Two execution tests now pin their start tier explicitly, because tier learning explores by design.
- Full unit suite: 541/541 **three runs in a row**.
- Migrations on an empty DB applied twice: 40, then 0.
- `next build` passes.
- **End-to-end suite (all projects, fresh database):** 71 passed.

**Migration numbering:** this work now uses 035–038, so Super Admin migrations should start at **039**.

### Phase 9: Comprehensive testing and hardening (branch `feature/skills-hardening`)

This phase has no migration and no new feature. It adds an acceptance suite that walks through every testing requirement, plus security, tenant-isolation and scale checks. It also fixes the one tenant-isolation defect those checks found.

**Defect found and fixed: workspace skills with the same key were pooled**
- Two workspaces may each own a *different* skill under the same key. The library allows this; only global keys are unique.
- Several places aggregated `skill_runs` and `skill_step_usage` by key alone, so the two tenants' evidence was mixed:
  - per-skill tier learning (Phase 8);
  - the discovery ranking signal (Phase 8);
  - the owner's performance and compatibility views (Phase 7);
  - Analytics (Phase 6).
- Only aggregate counts were mixed, never content. Still, workspace A's results could change which model tier workspace B's skill started at.
- The fix:
  - Global library skills still aggregate across workspaces (counts only).
  - A workspace's own skill learns only from that workspace's runs.
  - Performance, compatibility and the ranking signal cover global skills only.
  - Analytics shows workspace-owned skills as a single total (runs, workspaces, cost) instead of per key.
- Files: `tokens.ts`, `evaluation.ts`, `discovery.ts`, `admin.ts`, the Analytics tab, and EN/AR strings.

**Test-model fix:** the deterministic test model's `[skill:…]` hook accepted only letters and `_`. Real keys may contain digits, so it now matches the real key format. This is test infrastructure only.

**Acceptance suite: blueprint §13, items 1–25**

`tests/skills-acceptance.test.ts` has one test per item (8–9 and 14–15 are combined). It runs on the real code paths: library, governance, discovery, the tool executor, the agent runner and task engine, the optimizer, and learning. `tests/skills-provider.test.ts` covers item 24 over the **real Anthropic SDK path** against a local fake Messages API. Deeper cases stay in the per-feature files:

| # | Requirement | Acceptance test | Deeper coverage |
|---|---|---|---|
| 1 | Creating a skill | `acceptance` 1 | `skills-library` |
| 2 | Updating a skill | `acceptance` 2 | `skills-library`, `skills-governance` |
| 3 | Importing a skill | `acceptance` 3 | `skills-factory` (SKILL.md, JSON, zip, sources) |
| 4 | Generating a skill | `acceptance` 4 | `skills-factory` |
| 5 | Approving and rejecting | `acceptance` 5 | `skills-governance` |
| 6 | Discovering relevant skills | `acceptance` 6 | `skills-discovery` (EN/AR, hybrid) |
| 7 | Rejecting irrelevant skills | `acceptance` 7 | `skills-discovery` |
| 8 | Loading definitions | `acceptance` 8–9 | `skills-discovery`, `skills-tokens` |
| 9 | Loading resources | `acceptance` 8–9 | `skills-library` (integrity) |
| 10 | Single execution | `acceptance` 10 | `skills-execution` |
| 11 | Multiple skills (plans) | `acceptance` 11 | `skills-execution` |
| 12 | Resolving dependencies | `acceptance` 12 | `skills-execution` (transitive, cycles) |
| 13 | Missing dependencies | `acceptance` 13 | `skills-execution` |
| 14 | Assigning to agents | `acceptance` 14–15 | `skills-governance` (rules) |
| 15 | Enforcing permissions | `acceptance` 14–15, `skills-admin-access` | `skills-security` (S-1 matrix) |
| 16 | Caching and invalidation | `acceptance` 16 | `skills-tokens` |
| 17 | Token consumption | `acceptance` 17 | `skills-tokens` |
| 18 | Concurrent execution | `acceptance` 18 | `skills-execution` |
| 19 | Failure and recovery | `acceptance` 19 | `skills-execution` (timeouts, cancellation) |
| 20 | Version rollback | `acceptance` 20 | `skills-governance` |
| 21 | Tenant isolation | `acceptance` 21 | `skills-library`, `skills-discovery`, `skills-customer-boundary` |
| 22 | Imported-content security | `acceptance` 22 | `skills-factory`, `skills-security` (S-2…S-5) |
| 23 | Existing agents | `acceptance` 23 | `skills-discovery`, `skills.test` |
| 24 | Existing AI providers | `skills-provider` | `claude-provider` |
| 25 | Existing learning | `acceptance` 25 | `skills-evaluation` |

**Tenant isolation (item 21) is checked across every surface.** Workspaces A and B each own a skill with the same key, and the test checks:
- B cannot run, load, discover or list A's skill.
- B's runs never record A's skill.
- Tier statistics are per workspace.
- Performance and analytics do not pool the two.
- B's data export contains nothing of A's.

**Authentication and authorization of the owner's API.** `tests/skills-admin-access.test.ts` calls every handler of all 25 `/api/admin/skills` routes (36 handlers) through the real route wrapper as each of these, and none can read or change anything:

| Caller | Response |
|---|---|
| Nobody | 401 |
| A customer, even a workspace owner, with the token as a bearer and in the admin cookie | 401 |
| The owner before the second factor | 403 `mfa_required` |
| The fully verified owner from another origin (CSRF) | 403 on every write |

A snapshot of the library, versions, rules, review log and settings is identical afterwards. The customer side was already covered: `/api/skills/**` returns 404, and customer responses carry no skill data.

**Scale check: 10,000 skills**

`tests/scale/skills-discovery-10k.test.ts` runs on its own database through `vitest.scale.config.mts`, and is not part of `npm test` because it seeds 12,000 skills. To run it:

```
TEST_DATABASE_URL=postgres://…/nexus_scale_test npx vitest run --config vitest.scale.config.mts
```

The library holds 10,000 global skills built from a shared business vocabulary, so common words match thousands of skills (the worst case for ranking), plus 2,000 skills owned by 20 other tenants. Measured on the test container:

| Check | Result |
|---|---|
| Discovery: 8 request types × 5 rounds, including a 12-common-word worst case and Arabic | p50 **43 ms**, p95 **146 ms**, max 170 ms; a second run gave p50 48 ms, p95 128 ms (budget p95 < 400 ms) |
| Relevance | a specific Hajj-logistics skill still ranks **first** among 12,000 |
| Isolation | no other tenant's skill is ever returned |
| Query plan | the candidate query uses the GIN full-text index `skills_tsv_idx` |
| Owner library listing (search, filter, page 1 and 5, 50 per page) | p50 32 ms, p95 33 ms |

The check uses lexical discovery only. The vector path relies on the existing HNSW index, and its latency at scale needs embedding credentials (Voyage), so it is not measured here. It is listed under open items rather than claimed.

**Security findings this phase**
- **Found and fixed:** the cross-tenant aggregation described above (low severity: counts only).
- **No new findings in:**
  - owner-API authentication, 2FA, and the origin check;
  - the customer boundary;
  - import screening;
  - the permission matrix (deny beats allow; skills grant no tools);
  - cross-tenant runs, loads, listing and export.

**Open items (not claimed as done)**
- **Live provider check:** one task with real Claude, which needs API credits on the production key. Item 24 is proven against the real SDK path with a local fake API, not against Anthropic itself.
- **Hybrid (vector) discovery latency at 10k skills:** needs Voyage embeddings configured.
- **Owner action after deploy:** pick and confirm the billing workspace in Admin → Skills → Configuration (or set `NEXUS_PLATFORM_WORKSPACE_ID`).
- **Pending owner decisions from earlier phases:**
  - P-7 retention (assigned to the other account);
  - whether a customer's compliance export should keep skill-usage data;
  - whether to add a hard filter that strips skill names from model answers. Today the prompt tells agents never to name skills, but nothing enforces it.

**Files**
- New:
  - `tests/skills-acceptance.test.ts`
  - `tests/skills-provider.test.ts`
  - `tests/skills-admin-access.test.ts`
  - `tests/scale/skills-discovery-10k.test.ts`
  - `vitest.scale.config.mts`
- Changed:
  - `src/lib/skills/{tokens,evaluation,discovery,admin}.ts`
  - `src/components/admin/skills/analytics-tab.tsx`
  - `src/i18n/messages/admin-skills.ts`
  - `src/lib/ai/mock.ts`
- No migration.
- `vitest.config.mts` now excludes `tests/scale/**`. The acceptance and provider files clean up the global skills they create, so later files see an unchanged library.

**Results**
- Type check clean; ESLint 0 errors (12 existing warnings).
- Unit suite: **567/567, three runs in a row** (65 files, including 26 new tests).
- Migrations on an empty DB applied twice: 40, then 0.
- `next build` passes.
- Scale suite: 5/5.
- **End-to-end suite (all projects, fresh database): 71 passed.** The first full run had one failure: the admin sign-in helper's first visit to the login page was cut off by a second navigation to the same page (a test-harness race, before any Skills page loaded). The helper now retries that one navigation. The admin-skills project then passed 9/9 on its own, and the full suite passed 71/71.

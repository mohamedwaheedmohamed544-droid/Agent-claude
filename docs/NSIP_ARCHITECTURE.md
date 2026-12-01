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

# Phase 3: Multi-Provider AI and Integrations

Blueprint exit criterion: *"A task can be routed to an approved provider based on requirements, with reliable cost,
quality, and execution records."*

## What was built

### Provider abstraction (`src/lib/ai/providers/`)
One adapter interface (`call`, `listModels`, `configured`) with three implementations:

| Provider | API | Key | Notes |
|---|---|---|---|
| Anthropic | Messages API (SDK, streaming) | `ANTHROPIC_API_KEY` | Prompt caching, effort per tier, JSON schema output, server-side fallback |
| OpenAI | Chat Completions (`fetch`) | `OPENAI_API_KEY` (`OPENAI_BASE_URL` optional) | Function tools, `json_schema` output (strict mode only when the schema allows it) |
| Google Gemini | `generateContent` (`fetch`) | `GEMINI_API_KEY` (`GOOGLE_AI_BASE_URL` optional) | Function declarations; schemas reduced to the subset Gemini accepts |

The stored conversation format stays the Anthropic Messages shape; adapters translate text, `tool_use` and
`tool_result` to and from each provider. Thinking blocks are provider-specific and are not sent to other providers.
Errors are classified as **account** (bad key, no credits: other models of that provider are skipped), **retryable**
(rate limit, overload, 5xx, network: next candidate) or **fatal**. A refusal is returned as `model_refusal` and is
never re-sent to another model.

### Registry, policy and router (`src/lib/ai/router.ts`, `settings.ai`)
Workspace AI policy (Settings → AI models, admin only, audited as `ai_policy.updated` with before/after):

* **Approved providers** (default: Anthropic only, so existing workspaces behave exactly as before).
* **Highest data level per provider** (default Anthropic: Confidential; OpenAI and Gemini: Internal). Restricted data
  is blocked unless an admin raises a provider's level explicitly.
* **Routing**: balanced (evaluated quality, then cost), quality first, or lowest cost.
* **Fallback**: same provider only (default) or any approved provider.
* **Preferred provider** and per-provider, per-tier model overrides.

Agent policy (Agent Builder → AI): *Automatic* (workspace router chooses) or pinned to one provider (and optionally
a model). A pinned provider that the workspace has not approved is refused with `provider_not_allowed`; a pinned
agent never falls back to another provider.

For every model call the router keeps only providers that are approved, have a server key and may receive the
call's data classification, then orders them, adds same-provider fallbacks and (only if the policy allows)
other approved providers, and moves models with 3+ failures and no success in the last 5 minutes to the end.
If nothing qualifies the call fails with `no_approved_provider`, listing why each provider was excluded.

**Classification follows the data.** Agent steps pass the highest classification they have read so far, so a step
that starts on Internal data and then reads a Confidential file is re-routed on its next call. Meetings and the
final consolidation pass the highest classification of their inputs. Evaluations send synthetic Public data only.

### Execution records
`usage_records` now stores `provider`, `route_reason` and `fallback_from` for every attempt, successful or not
(migration `015`). Analytics show calls, tokens, cost, failures, fallbacks and latency per provider and model,
**cost per completed task**, and flag models with no known price (recorded at $0; set `NEXUS_MODEL_PRICING`).
System health shows each provider's approval, key presence (never values), reachability, data ceiling and whether
each routed model is available on the account.

### Evaluation (`src/lib/ai/evaluation.ts`, Settings → AI models → Model evaluation)
Six synthetic cases (no customer data) covering structured-output validity, instruction adherence (English and
Arabic), tool-use reliability (correct call; no call when not needed) and task completion. Each approved provider's
model runs every case with fallback disabled; results store pass/fail, detail, latency and cost. The last 30 days of
pass rates drive *quality* and *balanced* routing, so the cheapest model is not chosen just for being cheap.
Runs are admin-only, rate-limited (3 per 10 minutes), budget-checked per call and audited.

### Integrations
* **API-key connector framework** (`src/lib/integrations/apikey.ts`): token format check, verification call,
  AES-256-GCM encryption at rest, never returned or logged; a rejected token marks the connection for reconnection
  and tools stop calling the provider.
* **HubSpot CRM**: `hubspot_search_contacts`, `hubspot_search_deals` (L1, read), `hubspot_create_contact`,
  `hubspot_update_contact` (L3, approval unless the workspace auto-approves L3). Creating a contact with an existing
  email returns the existing record instead of a duplicate. CRM results are labelled Confidential (raising the step's
  classification and routing) and untrusted; agents with Internal clearance are refused.
* **Per-agent integration access**: Agent Builder → Permissions → "Integrations this agent may use". Enforced when
  the agent is compiled, on every tool call (audited `integration_not_allowed_for_agent`), and when a tool picks an
  account (an agent limited to Microsoft 365 never uses the Gmail connection).
* **Connection health monitoring**: the cron tick re-checks connections not checked in 6 hours (20 per tick) with a
  harmless read; rejected credentials mark the connection as needing reconnection, transient failures only record
  the error. The Integrations page shows the last check time.

## Migrations
* `015_multi_provider.sql`: `usage_records.provider/route_reason/fallback_from`, `model_eval_runs`, `model_eval_results`.
* `016_connector_health.sql`: `integrations.kind` (`oauth`/`api_key`), `integrations.last_checked_at`.

Both are additive; rollback SQL is in each file's header. Rolling back code without the migrations is safe (new
columns have defaults).

## Configuration
| Variable | Purpose |
|---|---|
| `OPENAI_API_KEY`, `GEMINI_API_KEY` | Enable those providers server-wide (each workspace must still approve them) |
| `OPENAI_MODELS`, `GEMINI_MODELS` | JSON `{ "fast": …, "standard": …, "advanced": … }` platform defaults |
| `NEXUS_MODEL_PRICING` | JSON `{ "model-prefix": [inputPer1M, outputPer1M] }` to correct or add prices |
| `HUBSPOT_API_BASE` | Override only for testing |

Default OpenAI and Gemini model names and prices are estimates; verify them against your accounts (System health
shows whether each routed model exists) and the providers' current price lists.

## Verification
* `tests/multi-provider.test.ts` (18 tests): OpenAI and Gemini adapters against local fake APIs (translation, tools,
  structured output, usage, error classification, refusals) and router guarantees: approved-only fallback,
  classification ceilings, mid-task re-routing, agent pinning, cost/quality ordering, health skipping, evaluation.
* `tests/hubspot-connector.test.ts` (9 tests): token verification and encrypted storage, CRM tools, approval gating,
  de-duplication, rejected tokens, clearance, per-agent integration access, health checks.
* `tests/claude-provider.test.ts`: the Anthropic adapter through the real SDK against a fake Messages API.

**Not verified:** real OpenAI, Gemini and HubSpot accounts. No keys were available in the build environment. The
fakes check our request shape and handling, not provider behaviour. Before relying on a provider: add its key, run
Analytics → System health, then Settings → AI models → Run evaluation.

## Not in this phase
* Web search stays on Claude's server tool. It requires Anthropic to be approved and is refused otherwise.
* Embeddings stay on Voyage AI.
* No data minimisation or redaction before prompts beyond secret redaction; provider terms, retention and regions
  must be reviewed by the customer before approving a provider.
* Salesforce, Zoho and other CRMs: the API-key framework is ready, but only HubSpot is implemented.

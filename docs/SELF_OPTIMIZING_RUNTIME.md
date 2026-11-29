# Self-Optimizing Runtime

Product Master V1.1 §8.3 (stages 2–3: pattern detection, performance optimization, intelligent routing) and §9
(smart model routing, cost per task). The runtime learns from its own executions and changes how it runs, inside the
operating core (`src/lib/optimizer/`), with no user action required. Its goal is fewer tokens for the same quality.

## How it learns

Every agent step is an observation: the reasoning tier it ran on, whether it succeeded, what it cost and how many
tokens it used (`optimizer_observations`). A person's "needs work" rating turns the observation for that step into a
failure, so feedback is part of the signal. Approvals, emergency stops, budget stops and provider outages are not
counted, because they say nothing about the tier.

## What it changes

| Mechanism | What happens | Guardrail |
|---|---|---|
| **Learned tier** | For each workspace and agent, the cheapest tier at or below the configured tier whose success rate, with 80% confidence (Wilson lower bound), is within 5 points of the configured tier's | At least 8 observations; never above the configured tier |
| **Exploration** | While a cheaper tier lacks evidence, about 15% of steps try it (chosen deterministically per step, stable across resumes) | Only the closest cheaper tier; a failure is retried one tier higher |
| **Escalation** | A step whose attempt failed on quality is retried one tier higher, above the configured tier if necessary | Only after a real quality failure |
| **Reversal** | A cheaper tier whose results drop below the bar stops being used; the reversal is logged | Automatic |
| **Decision reuse** | Planning and step-condition answers with identical inputs (same request, history, memory context and live agent roster) are served from a workspace-scoped cache | Never across workspaces; expires (planning 7 days, conditions 1 day); never for calls with tools; invalid answers are dropped |
| **Context compaction** | Once a step's history passes ~12k tokens, tool results older than the last two rounds are cut to an excerpt with a note; the agent can call the tool again | Assignment, assistant turns, tool pairing and recent results untouched |

With Anthropic's default configuration all tiers use the same model at different reasoning effort, so a cheaper tier
mainly saves thinking/output tokens. With per-tier models (Settings → AI models) it also moves to a cheaper model.

## Control and transparency

* Settings → Autonomy → Self-optimizing runtime: **Automatic** (default), **Observe only** (records outcomes without
  acting), **Off**. Agents pinned to a specific model are never changed.
* Analytics → Self-optimizing runtime: tokens and estimated cost saved by mechanism, the tier each agent currently
  runs and why. `GET /api/optimizer` returns the full report with evidence per tier.
* Every decision is in `optimizer_events` (downgrade, exploration, escalation, revert, cache_hit, compaction).

## What it does not do

* It does not rewrite agent instructions or permissions. Instruction changes come from people's corrections as
  lessons that need approval (see learning stage 1).
* It does not train or fine-tune models.
* Savings figures are estimates: cached and compacted tokens are counted directly; tier savings compare with the
  configured tier's measured average cost per successful step.

## Migration

`021_runtime_optimizer.sql`: `optimizer_observations`, `optimizer_events`, `llm_cache` (additive, rollback in the
header). Observations and events are included in workspace exports; the cache is derived data and is not.

## Tests

`tests/optimizer.test.ts` (12): the decision rule (exploit only with evidence, exploration share, escalation, off /
observe / pinned), compaction, real task runs that switch to a proven cheaper tier, learn from a rating, revert when
quality drops, respect "off", reuse an identical plan without crossing workspaces, and the savings report.

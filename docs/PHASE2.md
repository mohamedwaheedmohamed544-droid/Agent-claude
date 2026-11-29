# Phase 2 — Collaboration and Workflow Operations

**Exit criterion (Blueprint §13):** multiple agents can complete a business workflow together with traceable decisions
and controlled data access. Verified end to end by `e2e/workflows.spec.ts` against the production build.

## Workflow Studio (§6.2)

* **Definitions** (`src/lib/workflows/schema.ts`): steps of kind `agent`, `meeting` (2–4 participants chaired by راشد) or
  `review` (a person approves). Steps also have dependencies (independent steps run in parallel), an optional
  natural-language condition (the step is skipped when it does not hold), a retry budget (1–5), and typed inputs
  used as `{{input.key}}`.
* **Validation** (`src/lib/workflows/store.ts`) runs against the live workforce: active agents, meeting eligibility,
  loops, unknown inputs, and orphan review steps. It runs live in the editor and again on publish, because agents may
  have changed in the meantime.
* **Versions:** every saved change is an immutable `workflow_versions` row. A save that changes nothing creates no
  version (definitions are compared canonically). Every run records the exact `workflow_version` it executed.
* **Running:** the version becomes a task plan for the existing durable engine, so leases, parallel waves,
  conditions, retries, approvals, emergency stop, budgets and audit all apply unchanged.
* **Permissions:** drafts can be test-run by admins; published workflows can be run by any member; viewers cannot run.
* **Human review steps** open an approval through the internal `human_review` tool. It is never offered to or callable
  by agents, but it uses the same hash-bound flow, roles, notifications and audit as tool approvals. If approved,
  the reviewed work passes on to later steps. If rejected, the run stops with the reviewer's reason.
* **Templates** (`templates.ts`): tender response, weekly KPI report, lead pipeline, monthly content plan. Each step
  names a skill and the starter agents that usually have it, and is resolved against the workspace's own active agents.
* **Schedules** can run a published workflow with fixed inputs (`scheduled_tasks.workflow_id`). Archiving a workflow
  pauses its schedules.
* **UI:** `/workflows` (list and templates) and `/workflows/:id` (designer with a layered flow preview, step and input
  editors, live validation, save, publish, run, schedule, archive, and run history).

## Escalation to a person (§7.2)

`ask_human` is available to every specialist, and asking never needs a higher permission ceiling. The step pauses in
the approvals inbox; the person types an answer (or picks a suggested option) and the agent continues from it. If the
person declines, the agent proceeds on stated assumptions without asking again. The safety policy tells agents to ask
instead of guessing.

## Controlled data access (§9.3)

* `knowledge_files.classification` and `generated_artifacts.classification`: public, internal (default),
  confidential, restricted. Anyone with edit rights can raise a file's level; lowering it requires an admin.
* Each agent has a clearance in `permissions.dataClearance`: Confidential by default; Restricted needs an explicit grant.
* Enforced inside the tools, not by the model:
  * `knowledge_search`, `list_files` and automatic retrieval context filter out anything above the clearance.
  * `read_file` and spreadsheet analysis refuse such files and audit `data.access_blocked`.
* Outputs inherit the highest classification read or received, and deliverables are labelled with it.
* **Hand-off gate:** a step that would receive data above its agent's clearance, or above any meeting participant's,
  is blocked before the agent sees anything. The block is recorded as a blocked protocol message and audited as
  `data.handoff_blocked`.

## Collaboration protocol and traceability (§7.3)

Each `agent_messages` row (delegation, hand-off or result) records its business purpose, expected output, data
classification and permission check (`{allowed, clearance, level, reason}`), plus a delivery status.
`GET /api/tasks/:id/trace` builds one chronological record from stored data only:
* delegations, hand-offs and results, including blocked deliveries
* questions and answers
* reviews and approvals, with who decided
* meeting decisions and action items
* step outcomes and their classification
* the workflow version behind the run

The task page shows this as the **Collaboration trace**.

## Data

Migrations `010_workflows.sql` and `011_data_classification_protocol.sql` are additive. Their rollback SQL is in each
file's header.

## Executable skills (§6.3)

* A skill version declares **typed inputs and outputs**. Types are text, number, yes/no, list of text, or list of
  items with item fields. Each field can carry rules: required, allowed values, minimum items.
* A version also declares a **procedure** (the execution logic), the **required tools and data clearance**
  (permission requirements), and **test cases**.
* `runSkill` (`src/lib/skills/store.ts`) runs in this order:
  1. Permission check: the skill is assigned to the agent, the agent may use the required tools, and its clearance is
     sufficient. Otherwise the run is recorded as `blocked`.
  2. Input validation: invalid input is recorded as `invalid`, and the model is not called.
  3. A structured model call that follows the procedure.
  4. Output validation against the contract (`invalid` if it fails).
  5. The run is recorded in `skill_runs`, with secrets redacted.
* **Versioning:** published versions are immutable and agents only run the published version. Saving after
  publishing opens a new draft.
* **Test before publish:** a version can be published only when each of its test cases' latest run on that
  version succeeded. The server enforces this; the UI only reflects it.
* **Agent compatibility:** agents with an executable skill get the `use_skill` tool automatically, and the skill's
  contract is listed in their instructions. Permission is re-checked on every run.
* **Metrics:** runs by agents, success rate (excluding blocked runs), average duration, last use, usage per agent,
  and the full execution history (agent runs and test runs).
* **Built-in executable skills** (published, platform-tested): requirement extraction, lead qualification, KPI digest.
* **UI:** `/skills/:key` (skill studio).

## Memory classification

`memory_items.classification` follows the same rules as files:
* `memory_search` and automatic memory context return only memories within the agent's clearance, and recalled
  memory raises the step's classification.
* Agent-proposed memories inherit the highest classification the step has read.
* Restricted data is refused from agent memory.
* Lowering a memory's classification requires an admin.

## Event triggers

A published workflow can be started by an external system (CRM, website form, Zapier, Make, n8n) at
`POST /api/hooks/workflows/:triggerId`, authenticated with `Authorization: Bearer <secret>`.
* The secret is shown once and stored as a SHA-256 hash.
* A wrong id, wrong secret and a revoked trigger all return the same 401.
* Only the workflow's declared inputs are taken from the body, and they reach agents as **untrusted data**, never as
  instructions.
* Runs execute as the trigger's creator, with their current role checked on every call.
* Fire count, last run and last error are shown on the workflow page.

Migrations `012_executable_skills.sql`, `013_memory_classification.sql` and `014_workflow_triggers.sql` are additive.

## Remaining for Phase 3

* Classification-aware provider routing: decide which AI providers may receive which classification.
* HMAC-signed webhooks and idempotency keys for triggers, for systems that support them.

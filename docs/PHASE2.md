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

## Deferred to the next increment

* **Skill execution framework (§6.3):** skills with input/output schemas, execution logic, validation, versioning,
  test-before-publish and quality metrics. Skills today are instruction text plus required tools.
* Classification of memory items, and classification-aware provider routing (Phase 3).
* Event and webhook triggers for workflows. Today workflows run manually or on a schedule.

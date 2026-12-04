# Nexus AI

A multi-agent AI operating system. A central **Orchestrator** plans each request and delegates to seven
specialist agents — **Research, Business Development, Documents, Writing, Analytics, Operations, Marketing
Intelligence** — that work with your documents, memory and connected apps under an explicit
**approval engine**. Arabic (RTL) and English, light and dark.

Stack: Next.js 15 (App Router) · React 19 · TypeScript · Tailwind CSS 4 · PostgreSQL (Neon) + pgvector · Anthropic Claude API · Vercel.

AI: every agent and the orchestrator run on **Claude** (default `claude-opus-5-5`, adaptive thinking, effort per agent tier, server-side refusal fallback, prompt caching). Web search uses Claude's built-in web search tool. Semantic embeddings are optional via **Voyage AI** (Anthropic has no embeddings API); without a Voyage key, knowledge and memory search use keyword matching.

See **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for the design, task lifecycle, approval model and security model.

## Features

| Area | What it does |
|---|---|
| AI Workspace | Conversations with persistent history; live task runs showing plan, parallel steps, agent handoffs, tool activity, inline approvals, sources and deliverables |
| Orchestrator & tasks | Structured planning (direct / single / multi-agent), validated dependency graphs, parallel + conditional steps, retries with backoff, pause/resume/cancel/retry, crash-safe resumption |
| Approvals | L1 read & L2 prepare run automatically; L3 modify needs approval (configurable); L4 external always needs approval. Approval is bound to a hash of the exact parameters and executes once |
| Knowledge | Upload PDF, DOCX, XLSX, PPTX, CSV, TXT, MD, JSON → validated, parsed, chunked → keyword search, plus semantic search (pgvector) when Voyage embeddings are configured; file manager and knowledge bases |
| Memory | User / workspace / task memory with semantic retrieval; agent-proposed memories require approval; secrets are rejected |
| Deliverables | Word (.docx, RTL-aware) and Excel (.xlsx) generation, email drafts, reports |
| Integrations | Gmail & Outlook (search, send), Google & Outlook Calendar, Google Drive (search, upload) via OAuth; HubSpot CRM (contacts and deals) via private app token; webhooks; Claude web search. Per-agent integration access and automatic connection health checks |
| Multi-provider AI | Anthropic Claude, OpenAI and Google Gemini behind one router. Each workspace approves providers and sets the highest data level each may receive; calls route by data classification, agent policy, evaluated quality or cost; fallbacks never leave the approved list; every call records provider, model, routing reason, fallback and cost. Built-in model evaluation. See [docs/PHASE3.md](docs/PHASE3.md) |
| Virtual Office | Live 3D office (React Three Fiber) where each agent is an Arabic-named character — راشد (orchestrator), باحث, رائد, بيان, قلم, بصيرة, تميم, أثر — driven only by real backend events: delegation walks, working/reading/typing at desks, real agent-to-agent messages as speech bubbles, real meetings (2 rounds of agent contributions + chair's decisions and action items) in the glass meeting room. Live via Server-Sent Events; agent panels with assign/meeting/pause actions through the normal approval and permission system; dashboard, department, list and task views; WebGL fallback |
| Agent Management | Database-driven workforce — create, edit (versioned), duplicate, activate/deactivate, archive/restore, delete agents from the UI; Agent Builder (identity, avatar, responsibilities, Claude model, skills, tools, permission ceiling, relationships, office placement); Skills Registry, 12 templates, import/export, departments; "Ask راشد" natural-language design with preview + confirmation. A Runtime Factory compiles each agent from its stored config; the orchestrator discovers active agents per request |
| Adaptive office | Office generated from data: compact → standard → expanded → large → multi-floor (auto or manual), workstations allocated per department, agents walk in/out live as the workforce changes |
| Company onboarding | Six-step conditional questionnaire (EN/AR) → Company Operating Profile → Workforce Blueprint where every department, agent, approval point and integration shows *why* and which answers it rests on (provided / inferred / needs confirmation). Customers edit, then approve the exact version reviewed (hash-bound); the workforce is generated through the agent registry with least-privilege permissions and a live office. Nothing external is activated. See [docs/ONBOARDING.md](docs/ONBOARDING.md) |
| Workflow Studio | Versioned multi-agent workflows: agent, meeting and human-review steps, dependencies (parallel where possible), conditions, retries and inputs; templates resolved to your own agents; live validation; publish, run, schedule; every run records the version it used |
| Collaboration & data control | Agents can ask a person (`ask_human`) and continue from the answer. Files carry a classification (public → restricted); each agent has a data clearance enforced inside the tools, RAG context and every hand-off. Each task has a collaboration trace: delegations, hand-offs (purpose, expected output, classification, permission check), questions, reviews, decisions |
| Executable skills | Skills with typed input/output contracts, a procedure, validation rules, required tools and data clearance; versioned; a version publishes only after its test cases pass; every run recorded with success rate and duration; agents call them with `use_skill` |
| Workflow triggers | Start a published workflow from any external system via a secret webhook URL; posted values reach agents as untrusted data |
| Scheduled tasks | Recurring instructions (daily, workdays Sun–Thu, weekly, monthly; any timezone) that run as their creator through the normal engine and approvals. Claimed atomically (never twice), pause themselves if the creator loses permission. Started by the cron tick and by the app's 20-second poll while Nexus is open |
| Organizations | One organization owns several workspaces. Owners and admins manage members and workspaces and get admin access to every workspace the organization owns; members see the overview. Usage and spend across workspaces; organization audit trail. Individual accounts are unchanged |
| Data & privacy | Owner downloads a full workspace export (streamed NDJSON, files included, secrets never). Retention settings purge old conversations, finished tasks and audit entries. Owner-scheduled workspace deletion with a 7-day grace period during which work is stopped and deletion can be cancelled |
| Learning | Rate any finished task result or agent step; a correction becomes a lesson for that agent, used only after approval in Memory. Agent quality (success rate, ratings, corrections, lessons) with insights on recurring problems. Owner-controlled consent for central learning, off by default (nothing is sent: no central pipeline exists yet) |
| Self-optimizing runtime | The runtime learns from its own results to cut token use: an agent moves to a cheaper reasoning tier only after measured success matches its configured tier (and reverts if quality drops), failed steps are retried one tier higher, identical planning decisions are reused within the workspace, and long step histories are compacted. Ratings count as results. Automatic by default; observe-only or off in Settings. See [docs/SELF_OPTIMIZING_RUNTIME.md](docs/SELF_OPTIMIZING_RUNTIME.md) |
| Budgets | Workspace, department and agent budgets (daily and monthly, in the workspace's time zone). Admins are alerted at a chosen share (default 80%); work stops with a clear message when a budget is used up. Settings → Budgets |
| Control | Emergency stop, per-tool enable/disable, agent prompt/tool/model customisation with version history, roles (owner/admin/member/viewer), audit log, usage & cost analytics, system health |

## Setup

```bash
npm install
cp .env.example .env.local   # fill DATABASE_URL, ANTHROPIC_API_KEY, NEXUS_ENCRYPTION_KEY
npm run db:migrate
npm run dev
```

Open http://localhost:3000 and create an account (you become owner of your workspace). The platform's admin panel is separate: it is at `/admin-panel`, with its own username and password (`ADMIN_PANEL_USERNAME`, `ADMIN_PANEL_PASSWORD`) and a mandatory two-step verification; see [docs/ADMIN_PANEL.md](docs/ADMIN_PANEL.md).

### Environment variables

All variables are documented in [`.env.example`](.env.example). Required: `DATABASE_URL`, `ANTHROPIC_API_KEY`.
Strongly recommended: `NEXUS_ENCRYPTION_KEY` (needed to connect integrations), `CRON_SECRET`, `NEXUS_APP_URL`. Optional: `VOYAGE_API_KEY` for semantic search,
`ANTHROPIC_MODEL` (default `claude-opus-5-5`) and `ANTHROPIC_FALLBACK_MODEL`, and `OPENAI_API_KEY` / `GEMINI_API_KEY` to offer those providers (each workspace must approve them in Settings → AI models).
**Analytics → System health** checks every configured model against your Anthropic account's model list.

### Deploying to Vercel

1. Set the environment variables in the Vercel project (Production + Preview).
2. Vercel runs `npm run vercel-build`, which applies pending migrations (transactional, advisory-locked) and then builds.
3. `vercel.json` schedules `/api/cron/tick` daily (Hobby-plan limit). On Pro, change it to `*/5 * * * *` for faster
   recovery of interrupted tasks. Tasks also self-resume whenever a task page or list is open.
4. Uploads are limited to `NEXUS_MAX_UPLOAD_MB` (default 4 MB) because Vercel limits serverless request bodies to ~4.5 MB.

### Connecting Google / Microsoft 365

Register OAuth apps and add these redirect URIs:

* Google Cloud (Web application; enable Gmail, Calendar and Drive APIs): `${NEXUS_APP_URL}/api/integrations/google/callback`
* Microsoft Entra / Azure (Web platform; delegated `offline_access User.Read Mail.Read Mail.Send Calendars.ReadWrite`):
  `${NEXUS_APP_URL}/api/integrations/microsoft/callback`

Then set `GOOGLE_CLIENT_ID/SECRET`, `MICROSOFT_CLIENT_ID/SECRET` (and optionally `MICROSOFT_TENANT_ID`) and connect from **Integrations**.

### Removing all accounts

`scripts/reset-accounts.ts` deletes **every user and all workspace data** (keeps the schema and built-in catalogue).
It is a dry run unless given the exact confirmation phrase, and runs in one transaction:

```bash
DATABASE_URL="<production url>" npx tsx scripts/reset-accounts.ts                                  # counts only
DATABASE_URL="<production url>" npx tsx scripts/reset-accounts.ts --confirm "DELETE ALL ACCOUNTS"  # delete
```

It cannot be undone except through a Neon point-in-time restore. The admin panel is not affected (it does not use customer accounts).

## Testing

```bash
npm test                 # 158 unit/integration tests against a real Postgres test DB (mock LLM)
npm run build && npm run test:e2e   # 34 Playwright tests: API, tenant isolation, onboarding, workflows, desktop UI, mobile, agents, office — against `next start`
```

Tests need a local PostgreSQL 15+ with pgvector. Provision the disposable databases once with
`sudo -u postgres bash scripts/test-db/provision-local.sh` (role `nexus_test_runner`; databases `nexus_test`, `nexus_e2e`,
`nexus_scale_test`, `nexus_signup_race_test`, each carrying superuser-owned provenance and a disposable marker; plus the
dev database `nexus_dev`). The script only accepts databases it created itself: an existing database without its
provenance is refused and left untouched, as is a role with unsafe attributes. Databases created by the first version
of the script (no provenance) must be dropped and re-provisioned. `scripts/test-db/provision-selftest.sh` checks
these refusals. Test setup **drops the
`public` schema**, so it runs only with `NEXUS_ALLOW_TEST_DB_RESET=1` and only when `tests/db-reset-guard.ts` accepts the
target: loopback host, allowlisted database, role `nexus_test_runner`, no URL parameters, no `PG*` overrides, no Vercel
environment, and the marker on the live connection. `TEST_DATABASE_URL` and `E2E_DATABASE_URL` default to those
databases.

The **mock LLM** (`NEXUS_LLM_PROVIDER=mock`) is a deterministic stand-in used only by automated tests. It is blocked in
production unless explicitly overridden, and every mock answer is labelled `[mock]`.

## Known limitations

* Live Claude behaviour (planning quality, web search) has not been verified against the real API in this build environment —
  no key was available. The Anthropic SDK request/response path is tested against a local fake of the Messages API, and
  the whole platform end-to-end with the mock model; run the app with your key and check **Analytics → System health**.
* Semantic (vector) search requires a Voyage AI key; without it, search is keyword-based.
* OAuth connectors are tested against mocked provider APIs; they need real client credentials to be exercised live.
* OpenAI, Gemini and HubSpot are tested against local fakes of their APIs only; no real accounts were available. Check them with System health and the model evaluation before relying on them.
* HubSpot is the only native CRM connector; others go through the approval-gated webhook tool.
* No OCR: scanned (image-only) PDFs are rejected with an explanation.
* Authentication is email + password; SSO, MFA, email verification and password reset are not implemented yet.
* Long documents are processed inside the upload request (≤ 300 s); very large files should be split.

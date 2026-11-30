# Platform audit — 29 November 2026

Scope: code quality, security and functionality of the whole platform, with a focus on organization accounts.

## 1. Automated suites

| Check | Result |
|---|---|
| TypeScript (`tsc --noEmit`) | pass |
| ESLint | pass, 0 warnings |
| Unit and integration tests (Vitest, real PostgreSQL) | 245 / 245 pass (after fixes; 242 before) |
| Production build | pass |
| End-to-end (Playwright: API, tenancy gate, UI EN/AR light/dark, mobile, office, agents, workflows, onboarding, organizations, data, learning) | 39 / 39 pass |

## 2. Security

| Area | Finding | Status |
|---|---|---|
| Authorization on 145 API handlers | Every workspace route goes through `workspaceRoute` (membership + role on the server). Public routes are only sign-in/up, health, cron (secret), webhook triggers (secret), OAuth callback (state) and invitations (token). | OK |
| Tenant isolation | Cross-tenant release gate (e2e) passes; organizations are isolated from each other (unit + e2e). | OK |
| Rate limiting | Sign-up limiter triggered during the audit (5 per 10 min per IP) as designed. | OK |
| **Memory governance** | Any member could approve agent-proposed memories (including lessons from feedback, which change agent behavior) and edit or delete memories created by others. | **Fixed**: approval is admin-only; members change only memories they created or their personal ones (server-enforced, UI aligned). Tests: `tests/memory-permissions.test.ts`. |
| Encrypted secrets | Versioned keys, rotation, no secrets in exports (tested). | OK |
| Dependencies (`npm audit --omit=dev`) | PostCSS inside Next.js (high): only processes the project's own CSS at build time, not attacker input; fix needs Next.js 16 (major upgrade). uuid inside exceljs (moderate): affects v3/v5/v6 with a caller-supplied buffer; suggested fix downgrades exceljs. | Low exploitability. PostCSS resolved 2026-11-30 by upgrading to Next.js 16.4.6; the uuid/exceljs advisory remains (fix would downgrade exceljs) |

## 3. Organizations (walk-through in a real browser with owner, admin and plain member)

Verified working: creating an organization and a workspace in it; adding members by role; organization name in the
workspace switcher; admins reach and administer organization workspaces (settings, pages, starting tasks);
plain members see the overview only and are refused when forging access; moving a personal workspace in grants
admin access and detaching removes it immediately; Arabic layout.

| Finding | Status |
|---|---|
| A plain member could not leave an organization (only owners/admins could remove members) | **Fixed**: "Leave organization" for every member; the last owner is protected |
| No way to delete an organization from the UI (API only) | **Fixed**: "Delete organization" for owners, blocked while workspaces remain |
| On phones, card header buttons squeezed titles to one word per line (Organization → Workspaces) | **Fixed** globally in `CardHeader`: buttons wrap below the title |
| Success messages showed a warning icon | **Fixed**: icon follows the message tone |
| Members can only be added by the email of an existing account | Known limitation (no organization invitation links yet) |

## 4. Tablet

Every section at iPad portrait (820×1180) and landscape (1180×820), English and Arabic (80 page views): no
horizontal overflow, no error states, no squeezed headings, no page errors.

## 5. Not covered by this audit

* Real third-party accounts (Anthropic, OpenAI, Gemini, Google, Microsoft, HubSpot): verified against local fakes and
  the mock model only.
* Load and penetration testing by an external party.

# External integration verification

## What the automated tests cover (mocked, not real)

None of the automated tests calls a real external service. They exercise the platform's real client code against local fakes:

| Integration | Test (fake of the provider's API) | Covers |
|---|---|---|
| Anthropic | `tests/claude-provider.test.ts` (6): the real Anthropic SDK path against a local fake server | request shape, tool calls, errors, retries |
| OpenAI, Gemini | `tests/multi-provider.test.ts` (24): adapters against local fakes | request and response mapping, errors, fallback between providers |
| Model routing | `tests/model-capabilities.test.ts` (23) | capability-aware routing, platform and workspace policy |
| Google / Microsoft OAuth, Gmail, Outlook, calendars | `tests/integrations.test.ts` (31): fake token and API endpoints | PKCE and `state` handling, token encryption, refresh-once, scopes, idempotent sends |
| HubSpot | `tests/hubspot-connector.test.ts` (9): fake HubSpot API | key validation, reads, writes behind approval |
| End-to-end suites | Playwright with `NEXUS_LLM_PROVIDER=mock` | the whole product with a deterministic mock model; no third-party calls |

## Real verification: `scripts/verify-integrations.ts`

The script is read-only by default. It uses only the credentials already configured, never prints a key or token, and exits non-zero when a configured check fails.

| Check | What it does | Side effects |
|---|---|---|
| Anthropic, OpenAI, Gemini | Lists models with the platform key | None. No tokens are consumed |
| Google OAuth, Microsoft OAuth | Confirms the app credentials are present. With `--workspace <id>`: reads the Gmail profile or Graph `/me` with that workspace's connection | None (read-only call) |
| HubSpot | With `--workspace <id>`: reads `account-info` with that workspace's key | None (read-only call) |
| E-mail delivery | **Only** with `--send-test-email <address> --via google\|microsoft`: sends one message to that address | One e-mail |

### Procedure (owner, on a trusted machine)

1. Pull the deployment's variables:

   ```
   vercel env pull .env.verify --environment=production
   ```

   This writes secrets to disk. Never commit the file, and delete it afterwards.
2. Check the platform keys:

   ```
   set -a; . ./.env.verify; set +a; npx tsx scripts/verify-integrations.ts
   ```

   Expect PASS for each AI provider that has a key, and SKIPPED for providers without one.
3. Run the OAuth consent flow. It needs a browser and cannot be scripted.
   - In the app, a workspace admin opens Integrations → Google (or Microsoft) → Connect.
   - Approve the consent screen with a test account.
   - Back in the app, press **Test**. It performs the same harmless read call.
4. Check a connected workspace from the command line (read-only):

   ```
   npx tsx scripts/verify-integrations.ts --workspace <workspace-id>
   ```

5. HubSpot: in Integrations → HubSpot, paste a private-app token, then press **Test**, or use step 4.
6. Optionally, send one e-mail to an address you own:

   ```
   npx tsx scripts/verify-integrations.ts --workspace <id> --send-test-email you@example.com --via google
   ```

7. Delete `.env.verify`.

Agents can only send e-mail through these connections, and every send is an approval-gated tool action. The platform sends no transactional e-mail of its own: invitations are shareable links.

## Results so far

- **Audit sandbox, 2026-12-01:** no AI keys, OAuth app credentials or HubSpot connections are present here. The real credentials exist only in the Vercel project. Every real check was **SKIPPED**; see `docs/audit-evidence/integrations-verification.txt`.
- **Negative path, same sandbox, with deliberately fake keys:**
  - Anthropic and Google returned authentication errors from their real endpoints;
  - OpenAI's host is not reachable from the sandbox network;
  - no key appeared in the output, and the exit code was 1.

  See `docs/audit-evidence/integrations-verification-fake-keys.txt`.
- **Real positive verification has not been performed.** It requires the owner to run the procedure above.

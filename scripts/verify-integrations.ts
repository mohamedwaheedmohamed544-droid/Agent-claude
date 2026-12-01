/**
 * Controlled verification of the real external integrations, using the credentials already configured in the
 * environment. Read-only by default; nothing is created, changed or sent, and no secret value is ever printed.
 *
 *   npx tsx scripts/verify-integrations.ts                         AI providers + OAuth/HubSpot configuration
 *   DATABASE_URL=... npx tsx scripts/verify-integrations.ts --workspace <id>
 *                                                                  + harmless read on that workspace's connections
 *   ... --workspace <id> --send-test-email you@example.com --via google|microsoft
 *                                                                  + sends ONE test e-mail (explicit opt-in only)
 *
 * Checks performed (each reports configured / ok / latency / error, never a key or token):
 *   OpenAI, Anthropic, Gemini   list models with the platform key (GET; no tokens are consumed)
 *   Google OAuth, Microsoft     app credentials present; with --workspace: Gmail profile / Graph /me read
 *   HubSpot                     with --workspace: account-info read with the workspace's key
 *   E-mail                      Gmail / Outlook send through the workspace's connection, only with --send-test-email
 *
 * Exit code: 0 when every configured check passed, 1 when a configured check failed, 2 on bad arguments.
 */
import { ADAPTERS, type ProviderId } from "@/lib/ai/providers";
import { OAUTH_PROVIDERS, providerConfig, type OAuthProviderId } from "@/lib/integrations/providers";
import { redactSecrets } from "@/lib/security/crypto";

type Row = { check: string; configured: boolean; ok: boolean | null; latencyMs?: number; detail: string };
const rows: Row[] = [];
const msg = (e: unknown) => redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 200);

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value?: T; error?: string }> {
  const t = Date.now();
  try { return { ms: Date.now() - t, value: await fn() }; } catch (e) { return { ms: Date.now() - t, error: msg(e) }; }
}

async function main() {
  const workspace = arg("--workspace");
  const emailTo = arg("--send-test-email");
  const via = arg("--via") as OAuthProviderId | undefined;
  if (emailTo && (!workspace || !via || !OAUTH_PROVIDERS.includes(via))) {
    console.error("--send-test-email needs --workspace <id> and --via google|microsoft");
    process.exit(2);
  }

  // AI providers: a model list proves the key is valid and the account reachable, at no token cost.
  for (const id of Object.keys(ADAPTERS) as ProviderId[]) {
    const a = ADAPTERS[id];
    const name = id === "google" ? "Gemini" : id === "openai" ? "OpenAI" : "Anthropic";
    if (!a.configured()) { rows.push({ check: name, configured: false, ok: null, detail: "no API key in this environment — not tested" }); continue; }
    const r = await timed(() => a.listModels());
    rows.push(r.error
      ? { check: name, configured: true, ok: false, latencyMs: r.ms, detail: r.error }
      : { check: name, configured: true, ok: true, latencyMs: r.ms, detail: `${r.value!.length} models listed` });
  }

  // OAuth apps (Google, Microsoft) and HubSpot.
  const needDb = workspace && !process.env.DATABASE_URL;
  if (needDb) { console.error("--workspace needs DATABASE_URL"); process.exit(2); }
  for (const p of OAUTH_PROVIDERS) {
    const cfg = providerConfig(p);
    const missing = cfg.requiredEnv.filter((k) => !process.env[k]);
    const label = p === "google" ? "Google OAuth" : "Microsoft OAuth";
    if (missing.length) { rows.push({ check: label, configured: false, ok: null, detail: `missing ${missing.join(", ")} — not tested` }); continue; }
    if (!workspace) { rows.push({ check: label, configured: true, ok: null, detail: "app credentials present; consent flow needs a browser, read check needs --workspace" }); continue; }
    const { testConnection } = await import("@/lib/integrations/oauth");
    const r = await timed(() => testConnection(workspace, p));
    const v = r.value;
    rows.push({ check: label, configured: true, ok: r.error ? false : !!v?.ok, latencyMs: v?.latencyMs ?? r.ms, detail: r.error ?? (v?.ok ? "read call succeeded" : v?.error ?? "not connected in this workspace") });
  }
  if (!workspace) rows.push({ check: "HubSpot", configured: false, ok: null, detail: "per-workspace key; needs --workspace — not tested" });
  else {
    const { getIntegration } = await import("@/lib/integrations/store");
    const { testApiKey } = await import("@/lib/integrations/apikey");
    if (!(await getIntegration(workspace, "hubspot"))) rows.push({ check: "HubSpot", configured: false, ok: null, detail: "not connected in this workspace — not tested" });
    else {
      const r = await timed(() => testApiKey(workspace, "hubspot"));
      rows.push({ check: "HubSpot", configured: true, ok: r.error ? false : !!r.value?.ok, latencyMs: r.value?.latencyMs ?? r.ms, detail: r.error ?? (r.value?.ok ? "account-info read succeeded" : r.value?.error ?? "failed") });
    }
  }

  // E-mail: only on explicit request, exactly one message, to the address given.
  if (!emailTo) rows.push({ check: "E-mail delivery", configured: !!workspace, ok: null, detail: "not sent (opt-in: --send-test-email <address> --via google|microsoft)" });
  else {
    const send = via === "google" ? (await import("@/lib/integrations/google")).gmailSend : (await import("@/lib/integrations/microsoft")).outlookSend;
    const r = await timed(() => send(workspace!, { to: [emailTo], subject: "Nexus AI integration check", body: "This is a one-off test message sent by scripts/verify-integrations.ts." }));
    rows.push({ check: `E-mail delivery (${via})`, configured: true, ok: !r.error, latencyMs: r.ms, detail: r.error ?? "one test message accepted by the provider" });
  }

  for (const r of rows) {
    const state = r.ok === null ? "SKIPPED" : r.ok ? "PASS" : "FAIL";
    console.log(`${state.padEnd(8)} ${r.check.padEnd(26)} ${r.latencyMs !== undefined ? `${r.latencyMs} ms`.padEnd(9) : "".padEnd(9)} ${r.detail}`);
  }
  const failed = rows.filter((r) => r.ok === false);
  console.log(`\n${rows.filter((r) => r.ok).length} passed, ${failed.length} failed, ${rows.filter((r) => r.ok === null).length} not tested`);
  process.exit(failed.length ? 1 : 0);
}
main().catch((e) => { console.error(msg(e)); process.exit(1); });

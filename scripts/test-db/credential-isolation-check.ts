/**
 * The remaining P2 evidence item, on its own: does Production's authentication REJECT the development/Preview
 * credential? One login attempt against Production's DIRECT host and Production's database (default neondb). No query
 * runs, no data is read; if the login were to succeed, the connection is closed immediately and the result is
 * AUTHENTICATED (a shared credential). Never prints a URL or password.
 *
 *   vercel env pull /tmp/dev.env --environment=preview --git-branch=personalization/cop-integration
 *   npx tsx scripts/test-db/credential-isolation-check.ts --env-file /tmp/dev.env --production-direct-host <ep-….aws.neon.tech> [--production-database neondb]
 *   rm /tmp/dev.env
 *
 * Result (stdout, JSON): rejected (SQLSTATE 28P01 or 28000) = PASS; AUTHENTICATED = FAIL (shared credential);
 * anything else (DNS, TLS, timeout, 3D000 …) = INCONCLUSIVE (not a pass). Exit code 0 only for rejected.
 */
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { operatorPair } from "../../src/lib/db-env";
import { migrationUrl } from "../migration-guard";
import { parseEnvFile } from "./preview-target-evidence";

export type IsolationResult = "rejected" | "AUTHENTICATED" | "inconclusive";
export function classify(code: string | undefined, authenticated: boolean): IsolationResult {
  if (authenticated) return "AUTHENTICATED";
  return code === "28P01" || code === "28000" ? "rejected" : "inconclusive";
}

async function main() {
  const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const envFile = arg("env-file"), prodHost = arg("production-direct-host"), prodDb = arg("production-database") ?? "neondb";
  if (!envFile || !prodHost) { console.error("usage: --env-file <pulled env> --production-direct-host <host> [--production-database neondb]"); process.exit(2); }
  if (/-pooler/i.test(prodHost)) { console.error("pass Production's DIRECT host (without -pooler)"); process.exit(2); }
  const env = parseEnvFile(readFileSync(envFile, "utf8"));
  const sel = migrationUrl({ VERCEL: "1", VERCEL_ENV: "development", ...operatorPair(env) }) /* Vercel selection rules on the inspected pair */;
  if (sel.error || !sel.url) { console.error(sel.error ?? "DATABASE_URL_UNPOOLED missing"); process.exit(2); }
  const u = new URL(sel.url);
  const role = decodeURIComponent(u.username);
  const c = new Client({ host: prodHost, port: 5432, database: prodDb, user: role, password: decodeURIComponent(u.password), ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15_000 });
  let code: string | undefined, authenticated = false;
  try { await c.connect(); authenticated = true; } catch (e) { code = (e as { code?: string }).code; }
  finally { await c.end().catch(() => {}); }
  const result = classify(code, authenticated);
  console.log(JSON.stringify({ check: "credential-isolation", testedAt: new Date().toISOString(), role, productionDirectHost: prodHost, productionDatabase: prodDb, result, sqlstate: code ?? null }, null, 2));
  process.exit(result === "rejected" ? 0 : 1);
}

if (process.argv[1]?.endsWith("credential-isolation-check.ts")) main();

import { createHash, randomBytes } from "node:crypto";

export const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
export const opaque = () => randomBytes(32).toString("base64url");
export const scopes = ["tasks:read", "results:read", "tasks:draft"];
type Client = { id: string; name: string; redirect: string };
export function settings(env = process.env) {
  if (env.NEXUS_MCP_ENABLED !== "1") return null;
  const origin = env.NEXUS_MCP_ORIGIN;
  if (!origin || !URL.canParse(origin) || !origin.startsWith("https://") || new URL(origin).origin !== origin) return null;
  const clients: Client[] = [];
  for (const name of ["ChatGPT", "Claude"]) {
    const prefix = "NEXUS_MCP_" + name.toUpperCase();
    const id = env[prefix + "_ID"], redirect = env[prefix + "_REDIRECT"];
    if (!id && !redirect) continue;
    if (!id || !redirect || !URL.canParse(redirect) || clients.some(c => c.id === id)) return null;
    const u = new URL(redirect);
    if (u.protocol !== "https:" || u.username || u.password || u.hash || u.search || u.href !== redirect) return null;
    clients.push({ id, name, redirect });
  }
  return clients.length ? { origin, clients, resource: origin + "/api/mcp" } : null;
}
export type Config = NonNullable<ReturnType<typeof settings>>;
export function unique(p: URLSearchParams) {
  return Array.from(p.keys()).every(k => p.getAll(k).length === 1);
}
export function authorization(p: URLSearchParams, cfg: Config) {
  const client = cfg.clients.find(c => c.id === p.get("client_id") && c.redirect === p.get("redirect_uri"));
  const challenge = p.get("code_challenge") ?? "";
  const state = p.get("state");
  const requested = (p.get("scope") ?? "tasks:read").split(" ");
  if (!client || !unique(p) || !state || state.length > 2048 || p.get("response_type") !== "code" ||
      p.get("resource") !== cfg.resource || p.get("code_challenge_method") !== "S256" ||
      !/^[a-zA-Z0-9_-]{43}$/.test(challenge) || !requested.includes("tasks:read") ||
      requested.some(scope => !scopes.includes(scope))) return null;
  return { client, challenge, state, scope: requested.join(" ") };
}
export function redemption(p: URLSearchParams, cfg: Config) {
  const client = cfg.clients.find(c => c.id === p.get("client_id") && c.redirect === p.get("redirect_uri"));
  const code = p.get("code") ?? "", verifier = p.get("code_verifier") ?? "";
  if (!client || !unique(p) || p.get("grant_type") !== "authorization_code" || p.get("resource") !== cfg.resource ||
      !/^[A-Za-z0-9_-]{43}$/.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return null;
  return [digest(code), digest(verifier), client.id, client.redirect, cfg.resource];
}

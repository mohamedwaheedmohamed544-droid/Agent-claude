import { uuid, type Grant } from "./tasks";

type Options = {
  origin: string;
  issuer: string;
  clients: readonly string[];
  // Only a trusted authorization server may supply this record. Never decode an unverified bearer token.
  introspect: (token: string, signal: AbortSignal) => Promise<unknown>;
  tools: (getGrant: () => Promise<Grant | null>) => { list(): Promise<unknown>; call(name: string, args: unknown): Promise<unknown> };
};

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

async function boundedJson(req: Request): Promise<unknown> {
  const reader = req.body?.getReader();
  if (!reader) throw Error();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) { await reader.cancel(); throw new RangeError(); }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally { reader.releaseLock(); }
}

export function resourceServer(options: Options) {
  const { origin, issuer, clients } = options;
  for (const value of [origin, issuer]) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.origin !== value) throw Error("Expected a fixed HTTPS origin");
  }
  const resource = origin + "/api/mcp";
  const discovery = origin + "/.well-known/oauth-protected-resource/api/mcp";
  const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
  const headers = { "Cache-Control": "private, no-store" };
  const status = (code: number) => new Response(null, { status: code, headers });
  const challenge = (scope = false) => new Response(null, {
    status: scope ? 403 : 401,
    headers: { ...headers, "WWW-Authenticate": 'Bearer resource_metadata="' + discovery +
      '", scope="tasks:read"' + (scope ? ', error="insufficient_scope"' : "") },
  });
  return async (req: Request): Promise<Response> => {
    if (req.headers.has("origin") && req.headers.get("origin") !== origin) return status(403);
    if (req.url === discovery && req.method === "GET") {
      return Response.json({ resource, authorization_servers: [issuer], scopes_supported: ["tasks:read","tasks:draft","results:read"],
        bearer_methods_supported: ["header"] }, { headers });
    }
    if (req.url !== resource) return status(404);
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, Allow: "POST" } });
    const auth = req.headers.get("authorization") ?? "";
    const match = /^Bearer ([a-z0-9._~+/-]+=*)$/i.exec(auth);
    if (!match || auth.length > 8192) return challenge();
    if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return status(415);
    const version = req.headers.get("mcp-protocol-version");
    if (version !== null && !versions.includes(version)) return status(400);
    let body: unknown;
    try { body = await boundedJson(req); } catch (e) { return status(e instanceof RangeError ? 413 : 400); }
    if (!record(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") return status(400);
    const { id, method, params = {} } = body;
    if (!record(params) || (id === undefined ? !method.startsWith("notifications/") :
        typeof id !== "string" && !Number.isSafeInteger(id))) return status(400);
    try {
      const x = await options.introspect(match[1], AbortSignal.timeout(4000));
      if (!record(x) || x.active !== true || x.iss !== issuer || x.aud !== resource ||
          typeof x.client_id !== "string" || !x.client_id || !clients.includes(x.client_id) ||
          typeof x.sub !== "string" || !uuid.test(x.sub) ||
          typeof x.workspace_id !== "string" || !uuid.test(x.workspace_id) ||
          typeof x.exp !== "number" || !Number.isSafeInteger(x.exp) || x.exp * 1000 <= Date.now() ||
          (x.nbf !== undefined && (typeof x.nbf !== "number" || !Number.isSafeInteger(x.nbf) || x.nbf * 1000 > Date.now())))
        return challenge();
      if (typeof x.scope !== "string" || !x.scope.split(" ").includes("tasks:read")) return challenge(true);
      const grant: Grant = { userId: x.sub, workspaceId: x.workspace_id, clientId: x.client_id,
        expiresAtMs: x.exp * 1000, scopes: x.scope.split(" "), revoked: false };
      const api = options.tools(async () => grant);
      const result = (value: unknown) => Response.json({ jsonrpc: "2.0", id, result: value }, { headers });
      const error = (code: number, message: string) => Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { headers });
      if (id === undefined) return status(202);
      switch (method) {
        case "initialize":
          if (typeof params.protocolVersion !== "string" || !record(params.clientInfo) || !record(params.capabilities))
            return error(-32602, "Invalid params");
          return result({ protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
            capabilities: { tools: {} }, serverInfo: { name: "nexus", version: "0.1.0" } });
        case "ping": return result({});
        case "tools/list": return result(await api.list());
        case "tools/call":
          if (typeof params.name !== "string") return error(-32602, "Invalid params");
          return result(await api.call(params.name, params.arguments));
        default: return error(-32601, "Method not found");
      }
    } catch { return status(503); }
  };
}

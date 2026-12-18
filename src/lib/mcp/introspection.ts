import { Buffer } from "node:buffer";

// Server configuration only. OAuth token introspection with confidential client authentication.
export function introspector(issuer: string, endpoint: string, client: string, secret: string, send = fetch) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.origin !== issuer || url.username || url.password ||
      url.search || url.hash || !client.trim() || !secret.trim()) throw Error("Invalid authorization configuration");
  const encode = (s: string) => new URLSearchParams({ x: s }).toString().slice(2);
  const credentials = Buffer.from(encode(client) + ":" + encode(secret)).toString("base64");
  return async (token: string, signal: AbortSignal): Promise<unknown> => {
    const response = await send(url, {
      method: "POST", signal, redirect: "error", cache: "no-store", credentials: "omit",
      headers: { Authorization: "Basic " + credentials, Accept: "application/json" },
      body: new URLSearchParams({ token, token_type_hint: "access_token" }),
    });
    if (response.status !== 200 || response.redirected ||
        response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
      throw Error("Authorization unavailable");
    return response.json();
  };
}

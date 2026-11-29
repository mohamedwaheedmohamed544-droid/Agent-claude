/**
 * HubSpot CRM v3 client (contacts and deals) using the workspace's private app token. A rejected token marks the
 * connection as needing reconnection; rate limits and server errors surface as retryable tool errors.
 */
import { ToolUserError } from "../tools/types";
import { apiKeyToken, hubspotBase, markApiKeyRejected } from "./apikey";
import { ProviderApiError } from "./errors";

export const CONTACT_PROPS = ["email", "firstname", "lastname", "phone", "company", "jobtitle", "lifecyclestage"] as const;
export const DEAL_PROPS = ["dealname", "amount", "dealstage", "pipeline", "closedate"] as const;

export interface CrmRecord { id: string; properties: Record<string, string | null> }

async function hs<T>(workspaceId: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const token = await apiKeyToken(workspaceId, "hubspot");
  let res: Response;
  try {
    res = await fetch(`${hubspotBase()}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new ToolUserError(`HubSpot could not be reached (${(e as Error).message}). Try again later.`);
  }
  const data = (await res.json().catch(() => ({}))) as T & { message?: string; category?: string };
  if (res.status === 401) {
    await markApiKeyRejected(workspaceId, "hubspot", "HubSpot rejected the stored token — reconnect required");
    throw new ToolUserError("HubSpot rejected the stored token. A workspace admin must reconnect HubSpot under Integrations; do not retry.");
  }
  if (res.status === 403) throw new ProviderApiError("hubspot", 403, "HubSpot", `${data.message ?? "missing scope"} — the private app needs the CRM scope for this action`);
  if (res.status === 429) throw new ToolUserError("HubSpot rate limit reached. Wait a moment before trying again.");
  if (res.status >= 400 && res.status !== 409) throw new ProviderApiError("hubspot", res.status, "HubSpot", data.message ?? "");
  return { status: res.status, data };
}

function toRecord(r: { id: string; properties?: Record<string, string | null> }, keep: readonly string[]): CrmRecord {
  const p = r.properties ?? {};
  return { id: r.id, properties: Object.fromEntries(keep.map((k) => [k, p[k] ?? null])) };
}

export async function searchContacts(workspaceId: string, q: string, limit: number): Promise<CrmRecord[]> {
  const { data } = await hs<{ results?: Array<{ id: string; properties: Record<string, string | null> }> }>(workspaceId, "POST", "/crm/v3/objects/contacts/search",
    { query: q, limit, properties: [...CONTACT_PROPS] });
  return (data.results ?? []).map((r) => toRecord(r, CONTACT_PROPS));
}

export async function searchDeals(workspaceId: string, q: string, limit: number): Promise<CrmRecord[]> {
  const { data } = await hs<{ results?: Array<{ id: string; properties: Record<string, string | null> }> }>(workspaceId, "POST", "/crm/v3/objects/deals/search",
    { query: q, limit, properties: [...DEAL_PROPS] });
  return (data.results ?? []).map((r) => toRecord(r, DEAL_PROPS));
}

/** Creates a contact. HubSpot enforces unique emails: a conflict returns the existing contact instead of a duplicate. */
export async function createContact(workspaceId: string, properties: Record<string, string>): Promise<CrmRecord & { deduplicated: boolean }> {
  const { status, data } = await hs<{ id?: string; properties?: Record<string, string | null>; message?: string }>(workspaceId, "POST", "/crm/v3/objects/contacts", { properties });
  if (status === 409) {
    const existing = /Existing ID:\s*(\d+)/.exec(data.message ?? "")?.[1];
    if (!existing) throw new ProviderApiError("hubspot", 409, "HubSpot", data.message ?? "conflict");
    return { id: existing, properties: { email: properties.email ?? null }, deduplicated: true };
  }
  return { ...toRecord({ id: data.id!, properties: data.properties }, CONTACT_PROPS), deduplicated: false };
}

export async function updateContact(workspaceId: string, id: string, properties: Record<string, string>): Promise<CrmRecord> {
  const { data } = await hs<{ id: string; properties?: Record<string, string | null> }>(workspaceId, "PATCH", `/crm/v3/objects/contacts/${encodeURIComponent(id)}`, { properties });
  return toRecord(data, CONTACT_PROPS);
}

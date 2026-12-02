/**
 * Skills Factory: external skill acquisition (docs/NSIP_ARCHITECTURE.md §7C). Skills may be fetched only from sources
 * the platform owner approved (decision D6: the list starts empty). Fetching goes through the SSRF-guarded client;
 * content is never executed and passes the same validation, screening, duplicate checks and approval as any import.
 */
import { query, queryOne } from "../../db";
import { AppError, badRequest, notFound } from "../../errors";
import { platformAudit } from "../../platform/audit";
import { safeFetch } from "../../security/net";
import type { Actor, Scope } from "../library";
import { importSkill, type IntakeResult } from "./import";

/** https, no credentials/query/fragment, and ending with "/" so a prefix can never match a sibling path (S-3). */
const PREFIX_RE = /^https:\/\/[a-z0-9.-]+(:[0-9]+)?\/(?:[^?#@\s]*\/)?$/;
const MAX_DOWNLOAD = 4 * 1024 * 1024;

export interface SkillSourceRow { id: string; label: string; urlPrefix: string; license: string | null; enabled: boolean; createdBy: string; createdAt: string }

export async function listSources(): Promise<SkillSourceRow[]> {
  return query<SkillSourceRow>(
    `SELECT id, label, url_prefix AS "urlPrefix", license, enabled, created_by AS "createdBy", created_at AS "createdAt" FROM skill_sources ORDER BY label`);
}

/** Approves a source. The prefix must be an https URL path (no credentials, query or fragment) and should end with "/". */
export async function addSource(p: { label: string; urlPrefix: string; license?: string | null }, actor: Actor): Promise<SkillSourceRow> {
  const prefix = p.urlPrefix.trim();
  if (!PREFIX_RE.test(prefix)) throw badRequest("The source must be an https URL path ending with \"/\", without credentials, query or fragment, e.g. https://raw.githubusercontent.com/org/repo/");
  if (!p.label?.trim()) throw badRequest("Give the source a name");
  if (!actor.reason || actor.reason.trim().length < 3) throw badRequest("A reason is required");
  const r = await queryOne<SkillSourceRow>(
    `INSERT INTO skill_sources(label, url_prefix, license, created_by) VALUES ($1,$2,$3,$4)
     RETURNING id, label, url_prefix AS "urlPrefix", license, enabled, created_by AS "createdBy", created_at AS "createdAt"`,
    [p.label.trim().slice(0, 120), prefix, p.license?.trim().slice(0, 200) || null, actor.label]).catch((e) => {
      if (String(e?.message).includes("duplicate")) throw new AppError(409, "conflict", "That source is already approved");
      throw e;
    });
  await platformAudit({ actorUserId: actor.userId ?? null, actorLabel: actor.label, action: "platform.skills.source_added", targetType: "skill_source", targetId: r!.id, reason: actor.reason, metadata: { label: r!.label, urlPrefix: prefix, license: r!.license }, ip: actor.ip ?? null });
  return r!;
}

export async function setSourceEnabled(id: string, enabled: boolean, actor: Actor): Promise<void> {
  if (!actor.reason || actor.reason.trim().length < 3) throw badRequest("A reason is required");
  const r = await queryOne("UPDATE skill_sources SET enabled=$2 WHERE id=$1 RETURNING id", [id, enabled]);
  if (!r) throw notFound("Source not found");
  await platformAudit({ actorUserId: actor.userId ?? null, actorLabel: actor.label, action: enabled ? "platform.skills.source_enabled" : "platform.skills.source_disabled", targetType: "skill_source", targetId: id, reason: actor.reason, ip: actor.ip ?? null });
}

/** The enabled source that covers a URL (the longest matching prefix), or null. */
export async function sourceFor(url: string): Promise<SkillSourceRow | null> {
  const rows = (await listSources()).filter((s) => s.enabled && s.urlPrefix.endsWith("/") && url.startsWith(s.urlPrefix));
  return rows.sort((a, b) => b.urlPrefix.length - a.urlPrefix.length)[0] ?? null;
}

/** Fetches a SKILL.md, skill.json or .zip from an approved source and imports it as a draft. */
export async function acquireFromUrl(p: { scope: Scope; url: string; asNewVersionOf?: string; allowSimilar?: boolean; domainKey?: string }, actor: Actor): Promise<IntakeResult> {
  let url: URL;
  try { url = new URL(p.url); } catch { throw badRequest("Invalid URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw badRequest("Only plain https URLs can be fetched");
  const source = await sourceFor(url.toString());
  if (!source) throw new AppError(403, "source_not_approved", "This URL is not under an approved skill source. The platform owner must approve the source first.");
  const res = await safeFetch(url.toString(), { headers: { accept: "*/*", "user-agent": "NexusSkillsFactory/1.0" } }, { maxBytes: MAX_DOWNLOAD + 1, timeoutMs: 20_000 });
  if (res.status !== 200) throw new AppError(502, "fetch_failed", `The source returned HTTP ${res.status}`);
  if (res.truncated || res.bytes.length > MAX_DOWNLOAD) throw new AppError(413, "too_large", "The skill file is larger than 4 MB");
  // A redirect must not leave the approved source.
  if (!(await sourceFor(res.finalUrl))) throw new AppError(403, "source_not_approved", "The source redirected outside the approved location");
  const filename = decodeURIComponent(url.pathname.split("/").pop() || "SKILL.md");
  return importSkill({
    scope: p.scope, filename, data: res.bytes, asNewVersionOf: p.asNewVersionOf, allowSimilar: p.allowSimilar, domainKey: p.domainKey,
    source: { kind: "external", origin: url.toString(), license: source.license ?? undefined, ref: res.headers.get("etag") ?? undefined, sourceId: source.id },
  }, actor);
}

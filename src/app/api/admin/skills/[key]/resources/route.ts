import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SkillKey, SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { getResource, putResource, removeResource } from "@/lib/skills/library";
import { RESOURCE_KINDS } from "@/lib/skills/library-schema";

/** Reads one resource (?version=&path=): text inline, binary as base64. Integrity-checked. */
export const GET = adminRoute(async ({ req, params }) => {
  const key = SkillKey.parse(params.key);
  const sp = new URL(req.url).searchParams;
  const r = await getResource(null, key, z.coerce.number().int().min(1).parse(sp.get("version")), z.string().min(1).max(200).parse(sp.get("path")));
  return { path: r.path, kind: r.kind, mediaType: r.mediaType, sha256: r.sha256, text: r.text, base64: r.bytes ? r.bytes.toString("base64") : null };
}, { rate: SKILLS_READ });

const Put = z.object({
  version: z.number().int().min(1), path: z.string().min(1).max(200), kind: z.enum(RESOURCE_KINDS), mediaType: z.string().max(120),
  text: z.string().optional(), base64: z.string().optional(), reason: Reason,
}).strict();

/** Adds or replaces a resource on a draft version (≈3 MB per upload through the API; larger files need a package import). */
export const PUT = adminRoute(async ({ req, ip, params }) => {
  const key = SkillKey.parse(params.key);
  const b = Put.parse(await readJson(req, 4_400_000));
  return putResource({ scope: null, key, version: b.version, path: b.path, kind: b.kind, mediaType: b.mediaType, text: b.text, base64: b.base64 }, ownerActor(ip, b.reason));
}, { rate: SKILLS_WRITE });

export const DELETE = adminRoute(async ({ req, ip, params }) => {
  const key = SkillKey.parse(params.key);
  const b = z.object({ version: z.number().int().min(1), path: z.string().min(1).max(200), reason: Reason }).strict().parse(await readJson(req));
  await removeResource({ scope: null, key, version: b.version, path: b.path }, ownerActor(ip, b.reason));
  return { ok: true };
}, { rate: SKILLS_WRITE });

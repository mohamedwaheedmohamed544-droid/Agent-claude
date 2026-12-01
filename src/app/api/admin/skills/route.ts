import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SkillKey, SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { createSkill, listLibrary } from "@/lib/skills/library";
import { skillsOverview } from "@/lib/skills/admin";

const Query = z.object({
  view: z.enum(["list", "overview"]).default("list"),
  scope: z.enum(["global", "all"]).default("global"),
  q: z.string().max(200).optional(), domain: z.string().max(60).optional(), lifecycle: z.string().max(20).optional(),
  enabled: z.enum(["true", "false"]).optional(), executable: z.enum(["true", "false"]).optional(),
  sort: z.enum(["name", "updated", "created", "key"]).optional(), order: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(), pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

/** Overview, or the library (search, filter, sort, paginate). `scope=all` adds workspaces' own skills (read-only). */
export const GET = adminRoute(async ({ req }) => {
  const q = Query.parse(Object.fromEntries(new URL(req.url).searchParams));
  if (q.view === "overview") return skillsOverview();
  return listLibrary({
    scope: q.scope === "all" ? "all" : null, q: q.q, domainKey: q.domain, lifecycle: q.lifecycle,
    enabled: q.enabled === undefined ? undefined : q.enabled === "true", executable: q.executable === undefined ? undefined : q.executable === "true",
    sort: q.sort, order: q.order, page: q.page, pageSize: q.pageSize,
  });
}, { rate: SKILLS_READ });

const Create = z.object({ key: SkillKey, content: z.record(z.string(), z.unknown()), contract: z.record(z.string(), z.unknown()).nullable().optional(), changeNote: z.string().max(500).optional(), reason: Reason }).strict();

/** Authors a new global skill as a draft (version 1). */
export const POST = adminRoute(async ({ req, ip }) => {
  const b = Create.parse(await readJson(req, 512 * 1024));
  return createSkill({ scope: null, key: b.key, content: b.content as never, contract: b.contract ?? undefined, changeNote: b.changeNote }, ownerActor(ip, b.reason));
}, { rate: SKILLS_WRITE });

import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SkillKey, SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { getSkillMeta, getSkillVersion, listVersionHistory, saveVersion } from "@/lib/skills/library";
import { listRules, reviewHistory } from "@/lib/skills/governance";
import { skillRunsMeta, skillsAnalytics } from "@/lib/skills/admin";
import { query } from "@/lib/db";

/** Everything about one skill: metadata, versions, active and latest definitions, reviews, rules, usage (aggregates and run metadata only). */
export const GET = adminRoute(async ({ req, params }) => {
  const key = SkillKey.parse(params.key);
  const ws = new URL(req.url).searchParams.get("workspace");
  const scope = ws && /^[0-9a-f-]{36}$/.test(ws) ? ws : null;
  const meta = await getSkillMeta(scope, key);
  const history = await listVersionHistory(scope, key);
  const latest = history[0]?.version ?? 0;
  const [active, newest] = await Promise.all([
    meta.activeVersion ? getSkillVersion(scope, key, meta.activeVersion).catch(() => null) : Promise.resolve(null),
    latest && latest !== meta.activeVersion ? getSkillVersion(scope, key, latest).catch(() => null) : Promise.resolve(null),
  ]);
  const usage = (await skillsAnalytics(30)).perSkill.find((s) => s.key === key) ?? null;
  const usedBy = await query<{ key: string }>("SELECT key FROM skills WHERE workspace_id IS NULL AND $1 = ANY(depends_on)", [key]);
  return {
    meta, history, active, latest: newest, reviews: await reviewHistory(scope, key), rules: scope ? [] : await listRules(key),
    usage30d: usage, runs: await skillRunsMeta(key, 30), usedBy: usedBy.map((u) => u.key), readOnly: scope !== null || meta.builtin,
  };
}, { rate: SKILLS_READ });

const Save = z.object({ content: z.record(z.string(), z.unknown()), contract: z.record(z.string(), z.unknown()).nullable().optional(), changeNote: z.string().max(500).optional(), reason: Reason }).strict();

/** Saves new content: edits the open draft, or opens a new draft version. Released versions never change. */
export const PUT = adminRoute(async ({ req, ip, params }) => {
  const key = SkillKey.parse(params.key);
  const b = Save.parse(await readJson(req, 512 * 1024));
  return saveVersion({ scope: null, key, content: b.content as never, contract: b.contract ?? undefined, changeNote: b.changeNote }, ownerActor(ip, b.reason));
}, { rate: SKILLS_WRITE });

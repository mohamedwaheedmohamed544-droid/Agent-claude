import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { setSourceEnabled } from "@/lib/skills/factory/acquire";

export const PATCH = adminRoute(async ({ req, ip, params }) => {
  const b = z.object({ enabled: z.boolean(), reason: Reason }).strict().parse(await readJson(req));
  await setSourceEnabled(z.string().uuid().parse(params.id), b.enabled, ownerActor(ip, b.reason));
  return { ok: true };
}, { rate: SKILLS_WRITE });

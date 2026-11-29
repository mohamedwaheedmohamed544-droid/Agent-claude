import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { publishVersion } from "@/lib/skills/store";

/** Publishes a tested draft version; agents use it from now on. */
export const POST = workspaceRoute(async ({ req, user, role, workspaceId, params, ip }) => {
  const b = z.object({ version: z.number().int().min(1) }).parse(await readJson(req));
  return { version: await publishVersion({ workspaceId, userId: user.id, role, key: params.key, version: b.version, ip }) };
}, { minRole: "admin" });

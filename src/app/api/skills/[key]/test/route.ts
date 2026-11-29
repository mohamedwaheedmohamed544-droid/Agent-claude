import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { runTests } from "@/lib/skills/store";

export const maxDuration = 300;

/** Runs every test case of a version (default: latest). Results are recorded and gate publishing. */
export const POST = workspaceRoute(async ({ req, user, role, workspaceId, params }) => {
  const b = z.object({ version: z.number().int().min(1).optional() }).parse(await readJson(req));
  return runTests({ workspaceId, userId: user.id, role, key: params.key, version: b.version });
}, { minRole: "admin", rate: { limit: 20, windowSec: 60, bucket: "skill-test" } });

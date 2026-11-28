import { after } from "next/server";
import { readJson, workspaceRoute } from "@/lib/api";
import { createSchedule, listSchedules, runDueSchedules } from "@/lib/schedules/store";

export const dynamic = "force-dynamic";

export const GET = workspaceRoute(async ({ workspaceId }) => {
  after(() => runDueSchedules(3, workspaceId).catch(() => {}));
  return { schedules: await listSchedules(workspaceId) };
});

export const POST = workspaceRoute(async ({ req, workspaceId, user, role, ip }) => {
  const schedule = await createSchedule(workspaceId, user.id, role, await readJson(req, 16_000), ip);
  return Response.json({ schedule }, { status: 201 });
}, { minRole: "member", rate: { limit: 30, windowSec: 60, bucket: "schedules" } });

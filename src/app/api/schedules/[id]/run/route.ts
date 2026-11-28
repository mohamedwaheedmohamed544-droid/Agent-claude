import { z } from "zod";
import { workspaceRoute } from "@/lib/api";
import { badRequest } from "@/lib/errors";
import { runScheduleNow } from "@/lib/schedules/store";

export const POST = workspaceRoute(async ({ workspaceId, user, role, params }) => {
  if (!z.string().uuid().safeParse(params.id).success) throw badRequest("Invalid id");
  return runScheduleNow(workspaceId, params.id, user.id, role);
}, { minRole: "member", rate: { limit: 10, windowSec: 60, bucket: "schedule-run" } });

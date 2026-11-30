import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { cancelDeletion, DELETION_GRACE_DAYS, deletionStatus, scheduleDeletion } from "@/lib/data-lifecycle";

export const dynamic = "force-dynamic";

/** Whether deletion is scheduled for the current workspace (any member can see it). */
export const GET = workspaceRoute(async ({ workspaceId }) => ({ deletion: await deletionStatus(workspaceId), graceDays: DELETION_GRACE_DAYS }));

const Schedule = z.object({ confirmName: z.string().min(1).max(200) }).strict();

/** Schedules deletion after the grace period (workspace owner only; the exact workspace name is required). */
export const POST = workspaceRoute(async ({ req, workspaceId, user, ip }) => {
  const { confirmName } = Schedule.parse(await readJson(req));
  return { deletion: await scheduleDeletion(workspaceId, user.id, confirmName, ip), graceDays: DELETION_GRACE_DAYS };
}, { minRole: "owner", rate: { limit: 5, windowSec: 3600, bucket: "ws-delete" }, allowWhenSuspended: true });

/** Cancels a scheduled deletion (workspace owner only). */
export const DELETE = workspaceRoute(async ({ workspaceId, user, ip }) => cancelDeletion(workspaceId, user.id, ip), { minRole: "owner", allowWhenSuspended: true });

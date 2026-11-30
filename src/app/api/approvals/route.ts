import { after } from "next/server";
import { runDueSchedules } from "@/lib/schedules/store";
import { workspaceRoute } from "@/lib/api";
import { listApprovals } from "@/lib/approvals";

const STATUSES = new Set(["pending", "approved", "executing", "executed", "failed", "rejected", "expired", "superseded"]);

export const GET = workspaceRoute(async ({ req, workspaceId }) => {
  // The app polls this every 20 s; use it to start due scheduled tasks after the response is sent.
  after(() => runDueSchedules(3, workspaceId).catch(() => {}));
  const s = new URL(req.url).searchParams.get("status");
  const t = new URL(req.url).searchParams.get("taskId");
  return { approvals: await listApprovals(workspaceId, s && STATUSES.has(s) ? s : undefined, t && /^[0-9a-f-]{36}$/i.test(t) ? t : undefined) };
});

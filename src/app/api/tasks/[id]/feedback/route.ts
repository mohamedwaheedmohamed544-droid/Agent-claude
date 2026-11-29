import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { submitFeedback, taskFeedback } from "@/lib/learning";

export const dynamic = "force-dynamic";

/** The signed-in person's feedback on this task's result and steps. */
export const GET = workspaceRoute(async ({ workspaceId, user, params }) => ({ feedback: await taskFeedback(workspaceId, params.id, user.id) }));

const Body = z.object({
  stepId: z.string().uuid().nullable().optional(),
  rating: z.union([z.literal(1), z.literal(-1)]),
  comment: z.string().max(2000).nullable().optional(),
  correction: z.string().max(4000).nullable().optional(),
  applyNow: z.boolean().optional(),
}).strict();

/** Rate a result or step; a correction proposes a lesson for the agent (applied after approval, or now by admins). */
export const POST = workspaceRoute(async ({ req, workspaceId, user, role, params }) => {
  const b = Body.parse(await readJson(req));
  return submitFeedback(workspaceId, user.id, role, { taskId: params.id, ...b });
}, { rate: { limit: 60, windowSec: 600, bucket: "feedback" } });

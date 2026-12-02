import { workspaceRoute } from "@/lib/api";
import { notFound } from "@/lib/errors";

/**
 * Skills are a backend-only capability (owner decision): customers never browse, create or manage them. Skill
 * management lives in the owner-only admin panel; this customer endpoint no longer exists for any method.
 */
const gone = workspaceRoute(async () => { throw notFound(); });

export const GET = gone;
export const POST = gone;

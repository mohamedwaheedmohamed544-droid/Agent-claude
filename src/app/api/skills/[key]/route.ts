import { workspaceRoute } from "@/lib/api";
import { notFound } from "@/lib/errors";

/** Skills are backend-only (managed in the owner-only admin panel); not available to customers. */
const gone = workspaceRoute(async () => { throw notFound(); });

export const GET = gone;
export const PATCH = gone;
export const DELETE = gone;

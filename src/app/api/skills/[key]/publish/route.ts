import { workspaceRoute } from "@/lib/api";
import { notFound } from "@/lib/errors";

/** Skills are backend-only (managed in the owner-only admin panel); not available to customers. */
export const POST = workspaceRoute(async () => { throw notFound(); });

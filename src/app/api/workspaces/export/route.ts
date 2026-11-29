import { workspaceRoute } from "@/lib/api";
import { exportWorkspace } from "@/lib/data-lifecycle";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Full workspace export (owner only) as a streamed NDJSON download, so large workspaces are not limited by the
 * response-body size cap. Secrets are never included. Audited when the stream completes.
 */
export const GET = workspaceRoute(async ({ workspaceId, user }) => {
  const gen = exportWorkspace(workspaceId, user.id);
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await gen.next();
        if (done) controller.close(); else controller.enqueue(enc.encode(value));
      } catch (e) {
        controller.error(e);
      }
    },
    async cancel() { await gen.return(undefined); },
  });
  const date = new Date().toISOString().slice(0, 10);
  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": `attachment; filename="workspace-export-${date}.ndjson"`,
      "cache-control": "no-store",
    },
  });
}, { minRole: "owner", rate: { limit: 3, windowSec: 3600, bucket: "ws-export" } });

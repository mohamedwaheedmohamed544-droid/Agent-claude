import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { resetAdminMfa } from "@/lib/admin-panel/auth";

const Body = z.object({ code: z.string().trim().min(6).max(20) }).strict();

/** Removes the second factor so it can be set up again (e.g. a new phone). Every session must set it up again. */
export const POST = adminRoute(async ({ req, ip, session }) => {
  const b = Body.parse(await readJson(req));
  await resetAdminMfa(b.code, ip, { sessionTokenHash: session.tokenHash });
  return { ok: true };
}, { rate: { limit: 10, windowSec: 600, bucket: "admin-mfa-reset" } });

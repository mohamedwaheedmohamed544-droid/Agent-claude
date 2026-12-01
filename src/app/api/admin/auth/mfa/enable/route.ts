import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { enableAdminMfa } from "@/lib/admin-panel/auth";

const Body = z.object({ code: z.string().trim().min(6).max(20) }).strict();

/** Confirms the set-up with a code from the authenticator app. Returns the recovery codes once. */
export const POST = adminRoute(async ({ req, session, ip }) => {
  const b = Body.parse(await readJson(req));
  return enableAdminMfa(session, b.code, ip);
}, { allowUnverified: true, rate: { limit: 20, windowSec: 600, bucket: "admin-mfa-enable" } });

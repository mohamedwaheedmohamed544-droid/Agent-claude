import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { regenerateAdminRecoveryCodes } from "@/lib/admin-panel/auth";

const Body = z.object({ code: z.string().trim().min(6).max(20) }).strict();

/** Replaces the recovery codes (a current authenticator code is required). */
export const POST = adminRoute(async ({ req, ip }) => {
  const b = Body.parse(await readJson(req));
  return regenerateAdminRecoveryCodes(b.code, ip);
}, { rate: { limit: 10, windowSec: 600, bucket: "admin-mfa-codes" } });

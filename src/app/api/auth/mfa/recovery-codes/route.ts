import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { regenerateRecoveryCodes } from "@/lib/auth/mfa";

const Body = z.object({ code: z.string().trim().min(1).max(20) }).strict();

/** Replaces all recovery codes (a current authenticator code is required). */
export const POST = userRoute(async ({ req, user, ip }) => {
  const b = Body.parse(await readJson(req));
  return regenerateRecoveryCodes(user.id, b.code, ip);
}, { rate: { limit: 5, windowSec: 900, bucket: "mfa-recovery" } });

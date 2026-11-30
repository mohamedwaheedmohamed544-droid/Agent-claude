import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { disableMfa } from "@/lib/auth/mfa";

const Body = z.object({ password: z.string().min(1).max(200), code: z.string().trim().min(1).max(20) }).strict();

/** Turns two-step verification off (password and a current code required; refused for platform roles). */
export const POST = userRoute(async ({ req, user, ip }) => {
  const b = Body.parse(await readJson(req));
  return disableMfa(user.id, b.password, b.code, ip);
}, { rate: { limit: 5, windowSec: 900, bucket: "mfa-disable" } });

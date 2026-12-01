import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { verifyAdminMfa } from "@/lib/admin-panel/auth";
import { clearAdminCookie } from "@/lib/admin-panel/cookie";
import { AppError } from "@/lib/errors";

const Body = z.object({ code: z.string().trim().min(6).max(20) }).strict();

/** Second step of each sign-in: a current authenticator code or an unused recovery code. */
export const POST = adminRoute(async ({ req, session, ip }) => {
  const b = Body.parse(await readJson(req));
  try {
    return await verifyAdminMfa(session, b.code, ip);
  } catch (e) {
    if (e instanceof AppError && e.code === "account_locked") await clearAdminCookie();
    throw e;
  }
}, { allowUnverified: true, rate: { limit: 30, windowSec: 600, bucket: "admin-mfa-verify" } });

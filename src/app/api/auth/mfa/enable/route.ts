import { z } from "zod";
import { cookies } from "next/headers";
import { readJson, userRoute } from "@/lib/api";
import { SESSION_COOKIE } from "@/lib/auth/session";
import { confirmEnrollment } from "@/lib/auth/mfa";

const Body = z.object({ code: z.string().trim().min(1).max(20) }).strict();

/** Confirms enrollment with a code from the app; returns recovery codes once and signs out other devices. */
export const POST = userRoute(async ({ req, user, ip }) => {
  const b = Body.parse(await readJson(req));
  // The session this request uses (cookie, or bearer token), so it stays signed in while the others are signed out.
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  return confirmEnrollment(user.id, b.code, token, ip);
}, { rate: { limit: 10, windowSec: 900, bucket: "mfa-enable" } });

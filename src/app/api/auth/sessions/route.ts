import { cookies } from "next/headers";
import { userRoute } from "@/lib/api";
import { SESSION_COOKIE } from "@/lib/auth/session";
import { revokeOtherSessions, sessionCount } from "@/lib/auth/credentials";

export const GET = userRoute(async ({ user }) => ({ activeSessions: await sessionCount(user.id) }));

/** Sign out all other devices (keeps the current session). */
export const DELETE = userRoute(async ({ user, ip }) => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? null;
  return revokeOtherSessions(user.id, token, ip);
}, { rate: { limit: 10, windowSec: 600, bucket: "sessions-revoke" } });

import { z } from "zod";
import { cookies } from "next/headers";
import { readJson, userRoute } from "@/lib/api";
import { SESSION_COOKIE } from "@/lib/auth/session";
import { changePassword } from "@/lib/auth/credentials";

const Body = z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(1).max(200) }).strict();

/** Change password (current password required); every other session is revoked. */
export const POST = userRoute(async ({ req, user, ip }) => {
  const b = Body.parse(await readJson(req));
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? null;
  return changePassword(user.id, token, b.currentPassword, b.newPassword, ip);
}, { rate: { limit: 5, windowSec: 900, bucket: "password-change" } });

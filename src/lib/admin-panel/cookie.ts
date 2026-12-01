import { cookies } from "next/headers";
import { ADMIN_COOKIE } from "./config";

/** Host-only (no Domain attribute), so the cookie is never sent to the customer platform's domain. */
export async function setAdminCookie(token: string, expires: Date) {
  (await cookies()).set(ADMIN_COOKIE, token, {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/", expires,
  });
}

export async function clearAdminCookie() {
  (await cookies()).delete(ADMIN_COOKIE);
}

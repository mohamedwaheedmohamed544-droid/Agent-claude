import { z } from "zod";
import { cookies } from "next/headers";
import { readJson } from "@/lib/api";
import { adminPublicRoute, adminRoute } from "@/lib/admin-panel/route";
import { adminLogin, adminLogout, adminMfaState, getAdminSession } from "@/lib/admin-panel/auth";
import { ADMIN_COOKIE } from "@/lib/admin-panel/config";
import { clearAdminCookie, setAdminCookie } from "@/lib/admin-panel/cookie";

export const dynamic = "force-dynamic";

const Body = z.object({ username: z.string().min(1).max(200), password: z.string().min(1).max(500) }).strict();

/** Where the current visitor stands: signed in or not, second factor on or not, this session verified or not. */
export const GET = adminPublicRoute(async () => {
  const session = await getAdminSession((await cookies()).get(ADMIN_COOKIE)?.value);
  if (!session) return { signedIn: false };
  const mfa = await adminMfaState();
  return { signedIn: true, mfaEnabled: mfa.enabled, mfaVerified: session.mfaVerified, recoveryCodesLeft: session.mfaVerified ? mfa.recoveryCodesLeft : undefined };
});

/** Signs in with the username and password configured in the deployment's environment. */
export const POST = adminPublicRoute(async ({ req, ip }) => {
  const b = Body.parse(await readJson(req));
  const { token, expiresAt } = await adminLogin(b.username, b.password, { ip, userAgent: req.headers.get("user-agent") });
  await setAdminCookie(token, expiresAt);
  const mfa = await adminMfaState();
  return { signedIn: true, mfaEnabled: mfa.enabled, mfaVerified: false };
}, { rate: { limit: 20, windowSec: 300, bucket: "admin-login" } });

/** Signs out (allowed before the second factor too). */
export const DELETE = adminRoute(async ({ token, ip }) => {
  await adminLogout(token, ip);
  await clearAdminCookie();
  return { ok: true };
}, { allowUnverified: true });

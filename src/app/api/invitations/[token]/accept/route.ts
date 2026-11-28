import { cookies } from "next/headers";
import { userRoute } from "@/lib/api";
import { WORKSPACE_COOKIE } from "@/lib/auth/session";
import { acceptInvitation } from "@/lib/invitations";

/** Accept while signed in with the invited email. Switches the browser into the joined workspace. */
export const POST = userRoute(async ({ user, params, ip }) => {
  const r = await acceptInvitation({ token: params.token, userId: user.id, userEmail: user.email, ip });
  (await cookies()).set(WORKSPACE_COOKIE, r.workspaceId, { httpOnly: true, sameSite: "lax", path: "/", secure: process.env.NODE_ENV === "production", maxAge: 31536000 });
  return r;
}, { rate: { limit: 10, windowSec: 60, bucket: "invite-accept" } });

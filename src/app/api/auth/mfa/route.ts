import { userRoute } from "@/lib/api";
import { mfaStatus } from "@/lib/auth/mfa";

export const dynamic = "force-dynamic";

/** Two-step verification status of the signed-in user. */
export const GET = userRoute(async ({ user }) => ({ ...(await mfaStatus(user.id)), sessionVerified: user.mfaVerified }));

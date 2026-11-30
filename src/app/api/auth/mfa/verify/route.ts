import { z } from "zod";
import { publicRoute, readJson } from "@/lib/api";
import { setSessionCookie } from "@/lib/auth/session";
import { completeChallenge } from "@/lib/auth/mfa";

const Body = z.object({ challenge: z.string().min(1).max(200), code: z.string().trim().min(1).max(20) }).strict();

/** Second sign-in step: the challenge from /api/auth/login plus an authenticator code or a recovery code. */
export const POST = publicRoute(async ({ req, ip }) => {
  const b = Body.parse(await readJson(req));
  const { session, userId } = await completeChallenge(b.challenge, b.code, { ip, userAgent: req.headers.get("user-agent") });
  await setSessionCookie(session.token, session.expires);
  return { user: { id: userId } };
}, { rate: { limit: 20, windowSec: 300, bucket: "mfa-verify" } });

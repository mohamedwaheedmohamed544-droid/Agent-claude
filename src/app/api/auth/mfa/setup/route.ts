import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { startEnrollment } from "@/lib/auth/mfa";

const Body = z.object({ password: z.string().min(1).max(200) }).strict();

/** Starts enrollment (password required): returns the secret to add to an authenticator app. Not active until confirmed. */
export const POST = userRoute(async ({ req, user }) => {
  const b = Body.parse(await readJson(req));
  return startEnrollment(user.id, user.email, b.password);
}, { rate: { limit: 10, windowSec: 900, bucket: "mfa-setup" } });

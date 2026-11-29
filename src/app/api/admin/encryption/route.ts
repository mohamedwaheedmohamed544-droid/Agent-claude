import { userRoute } from "@/lib/api";
import { forbidden } from "@/lib/errors";
import { keyStatus, reencryptBatch } from "@/lib/security/key-rotation";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Platform-wide encryption key status (platform admins only): current and previous key ids (one-way fingerprints,
 * never key material) and how many stored values each key protects.
 */
export const GET = userRoute(async ({ user }) => {
  if (!user.isPlatformAdmin) throw forbidden("Platform administrators only");
  return keyStatus();
});

/** Re-encrypts the next batch of values under the current key (the cron tick also does this automatically). */
export const POST = userRoute(async ({ user }) => {
  if (!user.isPlatformAdmin) throw forbidden("Platform administrators only");
  return reencryptBatch(500, { userId: user.id });
}, { rate: { limit: 10, windowSec: 600, bucket: "reencrypt" } });

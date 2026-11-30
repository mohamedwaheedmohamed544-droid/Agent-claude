import { userRoute } from "@/lib/api";
import { requirePlatformPermission } from "@/lib/platform/roles";
import { keyStatus, reencryptBatch } from "@/lib/security/key-rotation";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Platform-wide encryption key status (platform owners only): current and previous key ids (one-way fingerprints,
 * never key material) and how many stored values each key protects.
 */
export const GET = userRoute(async ({ user }) => {
  requirePlatformPermission(user, "platform.encryption.view");
  return keyStatus();
});

/** Re-encrypts the next batch of values under the current key (the cron tick also does this automatically). */
export const POST = userRoute(async ({ user }) => {
  requirePlatformPermission(user, "platform.encryption.manage");
  return reencryptBatch(500, { userId: user.id });
}, { rate: { limit: 10, windowSec: 600, bucket: "reencrypt" } });

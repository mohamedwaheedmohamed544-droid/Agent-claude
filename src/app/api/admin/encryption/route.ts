import { userRoute } from "@/lib/api";
import { authorizePlatform } from "@/lib/platform/guard";
import { platformAudit } from "@/lib/platform/audit";
import { keyStatus, reencryptBatch } from "@/lib/security/key-rotation";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Platform-wide encryption key status (platform owners only): current and previous key ids (one-way fingerprints,
 * never key material) and how many stored values each key protects.
 */
export const GET = userRoute(async ({ user, ip }) => {
  await authorizePlatform(user, "platform.encryption.view", { ip, route: "GET /api/admin/encryption" });
  return keyStatus();
});

/** Re-encrypts the next batch of values under the current key (the cron tick also does this automatically). */
export const POST = userRoute(async ({ user, ip }) => {
  await authorizePlatform(user, "platform.encryption.manage", { ip, route: "POST /api/admin/encryption" });
  const result = await reencryptBatch(500, { userId: user.id });
  await platformAudit({ actorUserId: user.id, action: "platform.encryption.reencrypted", metadata: result, ip });
  return result;
}, { rate: { limit: 10, windowSec: 600, bucket: "reencrypt" } });

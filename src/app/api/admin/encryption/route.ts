import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { platformAudit } from "@/lib/platform/audit";
import { keyStatus, reencryptBatch } from "@/lib/security/key-rotation";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Encryption key status: key ids (one-way fingerprints, never key material) and how many values each key protects. */
export const GET = adminRoute(async () => keyStatus());

/** Re-encrypts the next batch of values under the current key (the cron tick also does this automatically). */
export const POST = adminRoute(async ({ ip }) => {
  const result = await reencryptBatch(500);
  await platformAudit({ actorLabel: ADMIN_ACTOR, action: "platform.encryption.reencrypted", metadata: result, ip });
  return result;
}, { rate: { limit: 10, windowSec: 600, bucket: "reencrypt" } });

import { adminRoute } from "@/lib/admin-panel/route";
import { startAdminMfaSetup } from "@/lib/admin-panel/auth";

export const dynamic = "force-dynamic";

/** Starts the second-factor set-up: QR code image, otpauth link and the secret for manual entry. */
export const POST = adminRoute(async () => startAdminMfaSetup(), { allowUnverified: true, rate: { limit: 20, windowSec: 600, bucket: "admin-mfa-setup" } });

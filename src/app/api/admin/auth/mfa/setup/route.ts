import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { startAdminMfaSetup } from "@/lib/admin-panel/auth";

export const dynamic = "force-dynamic";

const Body = z.object({ setupCode: z.string().max(200).optional() }).strict();

/**
 * Starts the second-factor set-up: QR code image, otpauth link and the secret for manual entry. The first enrollment
 * needs the setup code from the deployment settings (ADMIN_PANEL_SETUP_CODE).
 */
export const POST = adminRoute(async ({ req, session, ip }) => {
  const raw = req.headers.get("content-length") === "0" ? {} : await readJson(req).catch(() => ({}));
  const b = Body.parse(raw ?? {});
  return startAdminMfaSetup(session, b.setupCode ?? null, ip);
}, { allowUnverified: true, rate: { limit: 20, windowSec: 600, bucket: "admin-mfa-setup" } });

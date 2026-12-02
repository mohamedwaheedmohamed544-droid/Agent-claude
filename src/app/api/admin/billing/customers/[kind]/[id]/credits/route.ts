import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { CreditsPost, customerParam } from "@/lib/billing/admin-schemas";
import { deductCredits, grantCredits } from "@/lib/billing/wallets";

/**
 * Manual credit operations, each with a reason in the audit log: a grant (purchased / promotional / enterprise), a
 * top-up recorded against a package (e.g. paid by bank transfer while no payment provider is connected), or a deduction.
 */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const customer = customerParam(params);
  const b = CreditsPost.parse(await readJson(req));
  const base = { customer, reason: b.reason, actorLabel: ADMIN_ACTOR, ip, idempotencyKey: b.idempotencyKey ?? null };
  if (b.op === "grant") {
    return grantCredits({ ...base, walletType: b.walletType, amount: b.amount, expiresAt: b.expiresAt === undefined ? undefined : b.expiresAt ? new Date(b.expiresAt) : null });
  }
  if (b.op === "topup") return grantCredits({ ...base, packageId: b.packageId, reference: b.reference ?? null });
  return deductCredits({ ...base, amount: b.amount, walletType: b.walletType ?? null });
}, { rate: { limit: 60, windowSec: 600, bucket: "billing-admin" } });

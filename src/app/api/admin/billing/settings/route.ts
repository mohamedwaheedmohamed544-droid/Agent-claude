import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { SettingsBody } from "@/lib/billing/admin-schemas";
import { costBudgetPerCredit, getBillingSettings, listBillingSettingsHistory, updateBillingSettings } from "@/lib/billing/settings";

export const GET = adminRoute(async () => {
  const current = await getBillingSettings();
  return { current, costBudgetPerCreditSar: costBudgetPerCredit(current), history: await listBillingSettingsHistory(20) };
});

/** Writes a new settings version (applies from now on); the change and its reason are audited. */
export const PUT = adminRoute(async ({ req, ip }) => {
  const b = SettingsBody.parse(await readJson(req));
  return updateBillingSettings({ ...b, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 30, windowSec: 600, bucket: "billing-admin" } });

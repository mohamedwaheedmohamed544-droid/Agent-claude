import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { query } from "@/lib/db";
import { createPlan } from "@/lib/billing/catalog";
import { balancesOf, expireDueLots, verifyLedger } from "@/lib/billing/wallets";
import { liveSubscription, processRenewals, subscribe } from "@/lib/billing/subscriptions";
import { makeUser } from "./helpers";

it("processes nine due trials and eight remaining lots exactly once", async () => {
  const actor = { actorLabel: "admin-panel", reason: "local renewal regression" };
  const accounts: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < 9; i++) {
    const u = await makeUser("Trial fixture");
    const plan = await createPlan({ key: "batch-" + randomUUID().slice(0,8), name: "Trial",
      interval: "month", priceSar: 350, creditsPerCycle: 8000, trialDays: 14,
      trialCredits: i === 8 ? 0 : 300, status: "active", ...actor });
    const sub = await subscribe({ customer: { kind: "workspace", id: u.workspaceId }, planId: plan.id, withTrial: true, ...actor });
    expect(sub.status).toBe("trialing");
    accounts.push(sub.accountId);
    ids.push(sub.id);
    await query("UPDATE subscriptions SET current_period_start=now()-interval '14 days', current_period_end=now()-interval '1 second', trial_ends_at=now()-interval '1 second', billing_anchor=now()-interval '1 second' WHERE id=$1", [sub.id]);
    await query("UPDATE credit_lots SET expires_at=now()-interval '1 second' WHERE source_ref=$1", [sub.id]);
  }
  const lots = await query<{id:string}>("SELECT id FROM credit_lots WHERE account_id=ANY($1::uuid[]) AND remaining>0 AND expires_at<=now()", [accounts]);
  expect(lots).toHaveLength(8);
  for (let pass=0; pass<2; pass++) {
    await processRenewals(200);
    await expireDueLots(500);
    for (const id of accounts) {
      expect((await liveSubscription(id))?.status).toBe("active");
      expect((await balancesOf(id)).byWallet.subscription).toBe(8000);
      expect((await verifyLedger(id)).ok).toBe(true);
    }
    expect(await query("SELECT metadata->>'subscriptionId' FROM platform_audit_log WHERE action='billing.subscription.trial_converted' AND metadata->>'subscriptionId'=ANY($1::text[]) GROUP BY 1 HAVING count(*)=1", [ids])).toHaveLength(9);
    expect(await query("SELECT lot_id FROM credit_ledger_entries WHERE entry_type='expire' AND lot_id=ANY($1::uuid[]) GROUP BY 1 HAVING count(*)=1 AND sum(amount)=-300", [lots.map(l=>l.id)])).toHaveLength(8);
  }
});

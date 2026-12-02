import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { customerParam, SubscriptionPost, SubscriptionPut } from "@/lib/billing/admin-schemas";
import { cancelSubscription, changePlan, resumeSubscription, setPaymentState, subscribe } from "@/lib/billing/subscriptions";

const RATE = { limit: 60, windowSec: 600, bucket: "billing-admin" };

/** Subscribes the customer to a plan (optionally with the plan's trial). */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const customer = customerParam(params);
  const b = SubscriptionPost.parse(await readJson(req));
  return subscribe({ customer, planId: b.planId, withTrial: b.withTrial, reason: b.reason, actorLabel: ADMIN_ACTOR, ip });
}, { rate: RATE });

/** Plan change, cancellation (now or at period end), resuming a scheduled cancellation, or the manual payment state. */
export const PUT = adminRoute(async ({ req, ip, params }) => {
  const customer = customerParam(params);
  const b = SubscriptionPut.parse(await readJson(req));
  const actor = { customer, reason: b.reason, actorLabel: ADMIN_ACTOR, ip };
  switch (b.action) {
    case "change_plan": return changePlan({ ...actor, planId: b.planId });
    case "cancel": return cancelSubscription({ ...actor, atPeriodEnd: b.atPeriodEnd });
    case "resume": return resumeSubscription(actor);
    case "payment_state": return setPaymentState({ ...actor, status: b.status });
  }
}, { rate: RATE });

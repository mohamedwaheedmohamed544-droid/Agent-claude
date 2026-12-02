export type Wallet = "subscription" | "purchased" | "promotional" | "enterprise";
export const WALLETS: Wallet[] = ["subscription", "purchased", "promotional", "enterprise"];

export interface Plan {
  id: string; key: string; name: string; nameAr: string; description: string; interval: "month" | "year"; priceSar: number;
  creditsPerCycle: number; trialDays: number; trialCredits: number;
}
export interface TopupPackage { id: string; key: string; name: string; nameAr: string; credits: number; priceSar: number; validityDays: number | null }
export interface BillingRequest {
  id: string; kind: "subscribe" | "change_plan" | "topup" | "cancel" | "resume"; status: "pending" | "completed" | "declined" | "withdrawn";
  planName: string | null; planNameAr: string | null; packageName: string | null; packageNameAr: string | null; withTrial: boolean; note: string | null; requester: string; createdAt: string;
  decidedAt: string | null; decisionNote: string | null;
}
export interface Subscription {
  id: string; planId: string; planKey: string; planName: string; status: "trialing" | "active" | "past_due" | "cancelled"; interval: "month" | "year";
  priceSar: number; creditsPerCycle: number; currentPeriodStart: string; currentPeriodEnd: string; trialEndsAt: string | null; cancelAtPeriodEnd: boolean;
  pendingPlan: { id: string; key: string; name: string } | null; plan: Plan | null; periodCredits: { granted: number; remaining: number };
}

export interface BillingData {
  customer: { kind: "organization" | "workspace"; name: string; workspaces: number };
  subscription: Subscription | null;
  balances: { total: number; byWallet: Record<Wallet, number>; nextExpiry: { at: string; credits: number } | null };
  expiring: Array<{ walletType: Wallet; credits: number; expiresAt: string }>;
  usage: { since: string; until: string | null; used: number; previous: number; daily: Array<{ day: string; credits: number }>;
    byWorkspace: Array<{ id: string; name: string; credits: number }>; avgPerDay: number; daysOfCreditLeft: number | null };
  plans: Plan[];
  packages: TopupPackage[];
  ledger: Array<{ id: string; at: string; type: string; walletType: Wallet; credits: number; balanceAfter: number;
    detail: { source: "trial" | "subscription" | "upgrade" | "topup"; cycle: number | null; packageName: string | null; packageNameAr: string | null } | null }>;
  requests: BillingRequest[];
  validity: { purchased: number | null; promotional: number | null; enterprise: number | null };
}

export const WALLET_COLOR: Record<Wallet, string> = {
  subscription: "var(--accent)", purchased: "#10b981", promotional: "#f59e0b", enterprise: "#8b5cf6",
};

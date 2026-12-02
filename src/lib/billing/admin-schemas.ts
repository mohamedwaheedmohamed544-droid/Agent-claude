/** Request validation shared by the admin panel's billing API routes. */
import { z } from "zod";
import { notFound } from "../errors";
import { WALLET_TYPES } from "./settings";
import type { CustomerRef } from "./wallets";

export const Reason = z.string().trim().min(3).max(1000);
const Key = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{1,40}$/);
const Status = z.enum(["draft", "active", "archived"]);
const Sar = z.number().min(0).max(10_000_000);
const Credits = z.number().int().min(0).max(1_000_000_000_000);

export const PlanBody = z.object({
  key: Key, name: z.string().trim().min(1).max(120), nameAr: z.string().trim().max(120).optional(), description: z.string().trim().max(2000).optional(),
  interval: z.enum(["month", "year"]), priceSar: Sar, creditsPerCycle: Credits, trialDays: z.number().int().min(0).max(365).optional(),
  trialCredits: Credits.optional(), status: Status.optional(), sort: z.number().int().min(-1000).max(1000).optional(),
  acceptBelowTarget: z.boolean().optional(), reason: Reason,
}).strict();
export const PlanPatch = PlanBody.partial().extend({ reason: Reason }).strict();

export const PackageBody = z.object({
  key: Key, name: z.string().trim().min(1).max(120), nameAr: z.string().trim().max(120).optional(), credits: Credits.min(1), priceSar: Sar,
  validityDays: z.number().int().min(1).max(3650).nullable().optional(), status: Status.optional(), sort: z.number().int().min(-1000).max(1000).optional(),
  acceptBelowTarget: z.boolean().optional(), reason: Reason,
}).strict();
export const PackagePatch = PackageBody.partial().extend({ reason: Reason }).strict();

export const SettingsBody = z.object({
  creditValueSar: z.number().positive().max(1000), targetMargin: z.number().min(0).max(0.99),
  minExecutionCredits: z.number().int().min(0).max(1_000_000),
  validityDays: z.object({
    purchased: z.number().int().min(1).max(3650).nullable(), promotional: z.number().int().min(1).max(3650).nullable(), enterprise: z.number().int().min(1).max(3650).nullable(),
  }).strict(),
  consumptionOrder: z.array(z.enum(WALLET_TYPES)).length(4),
  reason: Reason,
}).strict();

export const SubscriptionPost = z.object({ planId: z.string().uuid(), withTrial: z.boolean().optional(), reason: Reason }).strict();
export const SubscriptionPut = z.discriminatedUnion("action", [
  z.object({ action: z.literal("change_plan"), planId: z.string().uuid(), reason: Reason }).strict(),
  z.object({ action: z.literal("cancel"), atPeriodEnd: z.boolean(), reason: Reason }).strict(),
  z.object({ action: z.literal("resume"), reason: Reason }).strict(),
  z.object({ action: z.literal("payment_state"), status: z.enum(["active", "past_due"]), reason: Reason }).strict(),
]);

export const CreditsPost = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("grant"), walletType: z.enum(["purchased", "promotional", "enterprise"]), amount: Credits.min(1),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(), reason: Reason, idempotencyKey: z.string().uuid().optional(),
  }).strict(),
  z.object({
    op: z.literal("topup"), packageId: z.string().uuid(), reference: z.string().trim().max(200).optional(), reason: Reason, idempotencyKey: z.string().uuid().optional(),
  }).strict(),
  z.object({
    op: z.literal("deduct"), amount: Credits.min(1), walletType: z.enum(WALLET_TYPES).nullable().optional(), reason: Reason, idempotencyKey: z.string().uuid().optional(),
  }).strict(),
]);

const CustomerParams = z.object({ kind: z.enum(["organization", "workspace"]), id: z.string().uuid() });

export function customerParam(params: Record<string, string>): CustomerRef {
  const p = CustomerParams.safeParse(params);
  if (!p.success) throw notFound("Customer not found");
  return p.data;
}

export function idParam(params: Record<string, string>): string {
  const p = z.string().uuid().safeParse(params.id);
  if (!p.success) throw notFound();
  return p.data;
}

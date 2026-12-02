"use client";

import { useMemo, useState } from "react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, Field, Input, Select, Skeleton, Stat, Table, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { STATUS_TONE, useDay, useNum, useSar } from "./shared";
import type { Plan } from "./plans-tab";
import type { TopupPackage } from "./packages-tab";

type Wallet = "subscription" | "purchased" | "promotional" | "enterprise";
const WALLETS: Wallet[] = ["subscription", "purchased", "promotional", "enterprise"];

interface Subscription {
  id: string; planId: string; planKey: string; planName: string; status: string; interval: "month" | "year"; priceSar: number; creditsPerCycle: number;
  currentPeriodStart: string; currentPeriodEnd: string; trialEndsAt: string | null; cancelAtPeriodEnd: boolean; pendingPlan: { id: string; name: string } | null;
}
interface Billing {
  accountId: string | null;
  subscription: Subscription | null;
  cycles: Array<{ id: string; seq: number; kind: string; planKey: string; periodStart: string; periodEnd: string; priceSar: number; creditsGranted: number }>;
  balances: { total: number; byWallet: Record<Wallet, number>; nextExpiry: { at: string; credits: number } | null } | null;
  lots: Array<{ id: string; walletType: Wallet; granted: number; remaining: number; expiresAt: string | null; source: string; spendable: boolean }>;
  ledger: Array<{ id: string; walletType: Wallet; entryType: string; amount: number; balanceAfter: number; reason: string | null; actorLabel: string; createdAt: string }>;
  integrity: { ok: boolean; entries: number; problem?: string } | null;
}

/** A customer's subscription and credit wallets, with every control (each change needs a reason and is audited). */
export function CustomerBillingCard({ kind, id }: { kind: string; id: string }) {
  const { t } = useT();
  const num = useNum();
  const day = useDay();
  const base = `/api/admin/billing/customers/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`;
  const { data, error, reload } = useApi<Billing>(base);
  const plans = useApi<{ plans: Plan[] }>("/api/admin/billing/plans");
  const packages = useApi<{ packages: TopupPackage[] }>("/api/admin/billing/packages");
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton className="h-48" />;
  const activePlans = (plans.data?.plans ?? []).filter((p) => p.status === "active");
  const activePackages = (packages.data?.packages ?? []).filter((p) => p.status === "active");
  const b = data.balances;

  return (
    <Card data-testid="customer-billing">
      <CardHeader title={t("adm.bill.cust.title")} description={t("adm.bill.cust.desc")}
        actions={data.integrity && <Badge tone={data.integrity.ok ? "success" : "danger"} dot>{data.integrity.ok ? t("adm.bill.cust.ledgerOk", { n: data.integrity.entries }) : t("adm.bill.cust.ledgerBad")}</Badge>} />
      <div className="space-y-6 px-5 pb-5">
        {data.integrity && !data.integrity.ok && <Alert tone="danger">{data.integrity.problem}</Alert>}

        <SubscriptionSection base={base} sub={data.subscription} plans={activePlans} onChanged={reload} />

        <div>
          <h3 className="mb-2 text-[13.5px] font-semibold text-fg">{t("adm.bill.wallets")}</h3>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" data-testid="wallet-balances">
            <Stat label={t("adm.bill.cust.total")} value={num(b?.total ?? 0)} hint={b?.nextExpiry ? t("adm.bill.cust.nextExpiry", { n: num(b.nextExpiry.credits), date: day(b.nextExpiry.at) }) : undefined} />
            {WALLETS.map((w) => <Stat key={w} label={t(`adm.bill.wallet.${w}`)} value={num(b?.byWallet[w] ?? 0)} tone="info" />)}
          </div>
        </div>

        <CreditsForm base={base} packages={activePackages} onChanged={reload} />

        {data.lots.length > 0 && (
          <div>
            <h3 className="mb-2 text-[13.5px] font-semibold text-fg">{t("adm.bill.cust.lots")}</h3>
            <Table>
              <thead><tr><Th>{t("adm.bill.wallet")}</Th><Th>{t("adm.bill.cust.source")}</Th><Th className="text-end">{t("adm.bill.cust.granted")}</Th><Th className="text-end">{t("adm.bill.cust.remaining")}</Th><Th>{t("adm.bill.cust.expires")}</Th></tr></thead>
              <tbody>
                {data.lots.map((l) => (
                  <tr key={l.id} className={l.spendable ? "" : "opacity-60"}>
                    <Td>{t(`adm.bill.wallet.${l.walletType}`)}</Td><Td>{t(`adm.bill.source.${l.source}`)}</Td>
                    <Td className="text-end tabular-nums">{num(l.granted)}</Td><Td className="text-end tabular-nums">{num(l.remaining)}</Td>
                    <Td>{l.expiresAt ? day(l.expiresAt) : t("adm.bill.never")}{!l.spendable && <> · {t("adm.bill.cust.expiredPending")}</>}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}

        <div>
          <h3 className="mb-2 text-[13.5px] font-semibold text-fg">{t("adm.bill.cust.ledger")}</h3>
          {data.ledger.length === 0 ? <p className="text-[13px] text-fg-3">{t("adm.bill.cust.noLedger")}</p> : (
            <Table>
              <thead><tr><Th>{t("adm.bill.date")}</Th><Th>{t("adm.bill.cust.entry")}</Th><Th>{t("adm.bill.wallet")}</Th><Th className="text-end">{t("adm.bill.credits")}</Th><Th className="text-end">{t("adm.bill.cust.balance")}</Th><Th>{t("adm.bill.reason")}</Th></tr></thead>
              <tbody>
                {data.ledger.map((e) => (
                  <tr key={e.id}>
                    <Td className="whitespace-nowrap">{day(e.createdAt)}</Td><Td>{t(`adm.bill.entry.${e.entryType}`)}</Td><Td>{t(`adm.bill.wallet.${e.walletType}`)}</Td>
                    <Td className={`text-end tabular-nums ${e.amount < 0 ? "text-danger" : "text-success"}`}>{e.amount > 0 ? "+" : ""}{num(e.amount)}</Td>
                    <Td className="text-end tabular-nums">{num(e.balanceAfter)}</Td><Td className="max-w-[280px] truncate" >{e.reason ?? "—"}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </div>

        {data.cycles.length > 0 && (
          <div>
            <h3 className="mb-2 text-[13.5px] font-semibold text-fg">{t("adm.bill.cust.cycles")}</h3>
            <Table>
              <thead><tr><Th>#</Th><Th>{t("adm.bill.cust.kind")}</Th><Th>{t("adm.bill.plan")}</Th><Th>{t("adm.bill.cust.period")}</Th><Th className="text-end">{t("adm.bill.credits")}</Th></tr></thead>
              <tbody>
                {data.cycles.map((c) => (
                  <tr key={c.id}><Td>{c.seq}</Td><Td>{t(`adm.bill.cycle.${c.kind}`)}</Td><Td>{c.planKey}</Td><Td className="whitespace-nowrap">{day(c.periodStart)} → {day(c.periodEnd)}</Td>
                    <Td className="text-end tabular-nums">{num(c.creditsGranted)}</Td></tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </div>
    </Card>
  );
}

function useAction(onChanged: () => void) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ tone: "success", text: ok }); onChanged(); return true; } catch (x) { setMsg({ tone: "danger", text: (x as Error).message }); return false; } finally { setBusy(false); }
  };
  return { busy, msg, run };
}

type SubAction = "change_plan" | "cancel_end" | "cancel_now" | "resume" | "past_due" | "paid";

function SubscriptionSection({ base, sub, plans, onChanged }: { base: string; sub: Subscription | null; plans: Plan[]; onChanged: () => void }) {
  const { t } = useT();
  const sar = useSar();
  const num = useNum();
  const day = useDay();
  const { busy, msg, run } = useAction(onChanged);
  const [planId, setPlanId] = useState("");
  const [trial, setTrial] = useState(false);
  const [reason, setReason] = useState("");
  const actions = useMemo<SubAction[]>(() => {
    if (!sub) return [];
    const a: SubAction[] = ["change_plan"];
    if (sub.cancelAtPeriodEnd) a.push("resume"); else a.push("cancel_end");
    a.push("cancel_now");
    if (sub.status === "active") a.push("past_due");
    if (sub.status === "past_due") a.push("paid");
    return a;
  }, [sub]);
  const [action, setAction] = useState<SubAction>("change_plan");
  const selectedPlan = plans.find((p) => p.id === planId);

  if (!sub) {
    const submit = async (e: React.FormEvent) => {
      e.preventDefault();
      if (await run(() => api(`${base}/subscription`, { method: "POST", body: { planId, withTrial: trial, reason } }), t("adm.bill.cust.subscribed"))) setReason("");
    };
    return (
      <div>
        <h3 className="mb-2 text-[13.5px] font-semibold text-fg">{t("adm.bill.cust.subscription")}</h3>
        <p className="mb-3 text-[13px] text-fg-3">{t("adm.bill.cust.noSub")}</p>
        {plans.length === 0 ? <Alert tone="info">{t("adm.bill.cust.noActivePlans")}</Alert> : (
          <form onSubmit={submit} className="grid gap-3 md:grid-cols-[1.2fr_auto_1.4fr_auto] md:items-end">
            <Field label={t("adm.bill.plan")}>
              <Select value={planId} onChange={(e) => setPlanId(e.target.value)} required>
                <option value="">{t("adm.bill.cust.choosePlan")}</option>
                {plans.map((p) => <option key={p.id} value={p.id}>{p.name} · {sar(p.priceSar)} / {t(`adm.bill.interval.${p.interval}`)} · {num(p.creditsPerCycle)}</option>)}
              </Select>
            </Field>
            <label className="flex h-9 items-center gap-2 text-[13px]">
              <input type="checkbox" checked={trial} disabled={!selectedPlan?.trialDays} onChange={(e) => setTrial(e.target.checked)} />
              {selectedPlan?.trialDays ? t("adm.bill.cust.withTrial", { days: selectedPlan.trialDays }) : t("adm.bill.cust.noTrial")}
            </label>
            <Field label={t("adm.bill.reason")}><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} required /></Field>
            <Button type="submit" loading={busy} disabled={!planId || reason.trim().length < 3}>{t("adm.bill.cust.subscribe")}</Button>
          </form>
        )}
        {msg && <div className="mt-3"><Alert tone={msg.tone}>{msg.text}</Alert></div>}
      </div>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const body =
      action === "change_plan" ? { action, planId, reason } :
      action === "cancel_end" ? { action: "cancel", atPeriodEnd: true, reason } :
      action === "cancel_now" ? { action: "cancel", atPeriodEnd: false, reason } :
      action === "resume" ? { action, reason } :
      { action: "payment_state", status: action === "paid" ? "active" : "past_due", reason };
    if (await run(() => api(`${base}/subscription`, { method: "PUT", body }), t("adm.bill.cust.subChanged"))) setReason("");
  };

  return (
    <div data-testid="subscription">
      <h3 className="mb-2 text-[13.5px] font-semibold text-fg">{t("adm.bill.cust.subscription")}</h3>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
        <span className="font-medium text-fg">{sub.planName}</span>
        <Badge tone={STATUS_TONE[sub.status] ?? "neutral"} dot>{t(`adm.bill.sub.${sub.status}`)}</Badge>
        <span>{sar(sub.priceSar)} / {t(`adm.bill.interval.${sub.interval}`)}</span>
        <span>{t("adm.bill.cust.perCycle", { n: num(sub.creditsPerCycle) })}</span>
        <span className="text-fg-3">{t("adm.bill.cust.periodLine", { start: day(sub.currentPeriodStart), end: day(sub.currentPeriodEnd) })}</span>
      </div>
      {sub.cancelAtPeriodEnd && <div className="mb-3"><Alert tone="warning">{t("adm.bill.cust.cancelScheduled", { date: day(sub.currentPeriodEnd) })}</Alert></div>}
      {sub.pendingPlan && <div className="mb-3"><Alert tone="info">{t("adm.bill.cust.pendingPlan", { name: sub.pendingPlan.name, date: day(sub.currentPeriodEnd) })}</Alert></div>}
      <form onSubmit={submit} className="grid gap-3 md:grid-cols-[1fr_1.2fr_1.4fr_auto] md:items-end">
        <Field label={t("adm.bill.cust.action")}>
          <Select value={actions.includes(action) ? action : "change_plan"} onChange={(e) => setAction(e.target.value as SubAction)}>
            {actions.map((a) => <option key={a} value={a}>{t(`adm.bill.cust.act.${a}`)}</option>)}
          </Select>
        </Field>
        <Field label={t("adm.bill.plan")}>
          <Select value={planId} onChange={(e) => setPlanId(e.target.value)} disabled={action !== "change_plan"} required={action === "change_plan"}>
            <option value="">{t("adm.bill.cust.choosePlan")}</option>
            {plans.map((p) => <option key={p.id} value={p.id}>{p.name} · {sar(p.priceSar)} / {t(`adm.bill.interval.${p.interval}`)}</option>)}
          </Select>
        </Field>
        <Field label={t("adm.bill.reason")}><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} required /></Field>
        <Button type="submit" variant={action === "cancel_now" ? "danger" : "primary"} loading={busy}
          disabled={reason.trim().length < 3 || (action === "change_plan" && !planId)}>{t("adm.bill.apply")}</Button>
      </form>
      {action === "change_plan" && <p className="mt-2 text-[12.5px] text-fg-3">{t("adm.bill.cust.changeRule")}</p>}
      {action === "cancel_now" && <div className="mt-2"><Alert tone="warning">{t("adm.bill.cust.cancelNowWarn")}</Alert></div>}
      {msg && <div className="mt-3"><Alert tone={msg.tone}>{msg.text}</Alert></div>}
    </div>
  );
}

type CreditOp = "grant" | "topup" | "deduct";

function CreditsForm({ base, packages, onChanged }: { base: string; packages: TopupPackage[]; onChanged: () => void }) {
  const { t } = useT();
  const sar = useSar();
  const num = useNum();
  const { busy, msg, run } = useAction(onChanged);
  const [op, setOp] = useState<CreditOp>("grant");
  const [wallet, setWallet] = useState<Wallet>("promotional");
  const [amount, setAmount] = useState("");
  const [packageId, setPackageId] = useState("");
  const [reference, setReference] = useState("");
  const [expires, setExpires] = useState("");
  const [reason, setReason] = useState("");
  // One key per attempt: a double click or retry of the same form does not grant twice.
  const [idem, setIdem] = useState(() => crypto.randomUUID());

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const body =
      op === "grant" ? { op, walletType: wallet, amount: Number(amount), ...(expires ? { expiresAt: new Date(`${expires}T23:59:59Z`).toISOString() } : {}), reason, idempotencyKey: idem } :
      op === "topup" ? { op, packageId, reference: reference || undefined, reason, idempotencyKey: idem } :
      { op, amount: Number(amount), walletType: wallet, reason, idempotencyKey: idem };
    if (await run(() => api(`${base}/credits`, { body }), t("adm.bill.cust.creditsDone"))) {
      setAmount(""); setReason(""); setReference(""); setExpires(""); setIdem(crypto.randomUUID());
    }
  };
  const walletOptions: Wallet[] = op === "deduct" ? WALLETS : ["purchased", "promotional", "enterprise"];

  return (
    <div>
      <h3 className="mb-2 text-[13.5px] font-semibold text-fg">{t("adm.bill.cust.creditOps")}</h3>
      <form onSubmit={submit} className="grid gap-3 md:grid-cols-3 lg:grid-cols-[0.9fr_1fr_0.8fr_0.9fr_1.4fr_auto] lg:items-end">
        <Field label={t("adm.bill.cust.operation")}>
          <Select value={op} onChange={(e) => { const v = e.target.value as CreditOp; setOp(v); if (v !== "deduct" && wallet === "subscription") setWallet("promotional"); }}>
            {(["grant", "topup", "deduct"] as const).map((o) => <option key={o} value={o}>{t(`adm.bill.cust.op.${o}`)}</option>)}
          </Select>
        </Field>
        {op === "topup" ? (
          <Field label={t("adm.bill.package")}>
            <Select value={packageId} onChange={(e) => setPackageId(e.target.value)} required>
              <option value="">{t("adm.bill.cust.choosePackage")}</option>
              {packages.map((p) => <option key={p.id} value={p.id}>{p.name} · {num(p.credits)} · {sar(p.priceSar)}</option>)}
            </Select>
          </Field>
        ) : (
          <Field label={t("adm.bill.wallet")}>
            <Select value={wallet} onChange={(e) => setWallet(e.target.value as Wallet)}>
              {walletOptions.map((w) => <option key={w} value={w}>{t(`adm.bill.wallet.${w}`)}</option>)}
            </Select>
          </Field>
        )}
        {op === "topup" ? (
          <Field label={t("adm.bill.cust.reference")}><Input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={200} placeholder={t("adm.bill.cust.referenceHint")} /></Field>
        ) : (
          <Field label={t("adm.bill.credits")}><Input type="number" min={1} step={1} value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>
        )}
        <Field label={t("adm.bill.cust.expires")} hint={op === "grant" ? t("adm.bill.cust.expiresHint") : undefined}>
          <Input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} disabled={op !== "grant"} />
        </Field>
        <Field label={t("adm.bill.reason")}><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} required /></Field>
        <Button type="submit" variant={op === "deduct" ? "danger" : "primary"} loading={busy}
          disabled={reason.trim().length < 3 || (op === "topup" ? !packageId : !(Number(amount) > 0))}>{t("adm.bill.apply")}</Button>
      </form>
      {op === "topup" && packages.length === 0 && <div className="mt-2"><Alert tone="info">{t("adm.bill.cust.noActivePackages")}</Alert></div>}
      {msg && <div className="mt-3"><Alert tone={msg.tone}>{msg.text}</Alert></div>}
    </div>
  );
}

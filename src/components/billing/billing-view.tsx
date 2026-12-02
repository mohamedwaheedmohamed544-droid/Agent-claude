"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { ArrowDownRight, ArrowUpRight, CalendarClock, Check, Coins, CreditCard, Info, Lock, PackagePlus, Sparkles, Wallet as WalletIcon } from "lucide-react";
import { useApp } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, EmptyState, ErrorState, PageHeader, Skeleton, Table, Tabs, Td, Th, cx } from "@/components/ui";
import { BarChart, BreakdownBar, type BarDatum } from "@/components/analytics/charts";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { useBillingFormat } from "./format";
import { RequestDialog, type RequestTarget } from "./request-dialog";
import { WALLET_COLOR, WALLETS, type BillingData, type BillingRequest, type Plan } from "./types";

const STATUS_TONE: Record<string, "success" | "info" | "warning" | "danger" | "neutral"> = {
  active: "success", trialing: "info", past_due: "warning", cancelled: "danger",
};

/** The account's Billing page: plan, credits, token usage, plans and top-ups, history and requests. */
export function BillingView() {
  const { t, session } = useApp();
  const { data, error, reload } = useApi<BillingData>(session.canManageBilling ? "/api/billing" : null);
  const [target, setTarget] = useState<RequestTarget | null>(null);
  const [sent, setSent] = useState<BillingRequest | null>(null);

  if (!session.canManageBilling) {
    return (
      <>
        <PageHeader icon={<CreditCard className="size-5" />} title={t("nav.billing")} />
        <Card><EmptyState icon={<Lock className="size-5" />} title={t("billing.noAccess.title")} description={t("billing.noAccess.desc")} /></Card>
      </>
    );
  }

  const onSent = (r: BillingRequest) => { setTarget(null); setSent(r); void reload(); };
  const open = data?.requests.filter((r) => r.status === "pending") ?? [];

  return (
    <>
      <PageHeader icon={<CreditCard className="size-5" />} title={t("nav.billing")}
        description={data ? t(data.customer.kind === "organization" ? "billing.subtitle.org" : "billing.subtitle.ws", { name: data.customer.name, n: data.customer.workspaces }) : t("billing.subtitle")} />
      {error && <div className="mb-4"><ErrorState error={error} onRetry={reload} /></div>}
      {!data ? (
        <div className="grid gap-5 lg:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-56 rounded-2xl" />)}</div>
      ) : (
        <div className="space-y-6">
          {sent && <Alert tone="success" title={t("billing.sent.title")}>{t("billing.sent.desc")}</Alert>}
          {open.length > 0 && <OpenRequests requests={open} onChanged={reload} />}

          <div className="grid gap-5 lg:grid-cols-3">
            <PlanCard data={data} onRequest={setTarget} />
            <CreditsCard data={data} />
          </div>

          <UsageCard data={data} />
          <PlansSection data={data} onRequest={setTarget} pending={open} />
          <PackagesSection data={data} onRequest={setTarget} pending={open} />
          <HistoryCard data={data} />
          <HowItWorks data={data} />
        </div>
      )}
      {target && <RequestDialog target={target} onClose={() => setTarget(null)} onSent={onSent} />}
    </>
  );
}

function usePlanName() {
  const { locale } = useApp();
  return (p: { name: string; nameAr: string }) => (locale === "ar" && p.nameAr ? p.nameAr : p.name);
}

// ───────────────────────── Current plan ─────────────────────────

function PlanCard({ data, onRequest }: { data: BillingData; onRequest: (t: RequestTarget) => void }) {
  const { t } = useApp();
  const f = useBillingFormat();
  const planName = usePlanName();
  const sub = data.subscription;
  if (!sub) {
    return (
      <Card className="lg:col-span-2" data-testid="plan-card">
        <CardHeader title={t("billing.plan.title")} />
        <div className="px-5 pb-6">
          <div className="rounded-2xl border border-dashed border-border bg-surface-2/50 p-6 text-center">
            <Sparkles className="mx-auto size-6 text-accent" aria-hidden />
            <p className="mt-2 text-[15px] font-semibold text-fg">{t("billing.plan.none")}</p>
            <p className="mx-auto mt-1 max-w-md text-[13px] text-fg-3">{t("billing.plan.noneDesc")}</p>
            {data.plans.length > 0 && <Button className="mt-4" onClick={() => document.getElementById("plans")?.scrollIntoView({ behavior: "smooth" })}>{t("billing.plan.choose")}</Button>}
          </div>
        </div>
      </Card>
    );
  }
  const used = Math.max(0, sub.periodCredits.granted - sub.periodCredits.remaining);
  const pct = sub.periodCredits.granted ? Math.min(100, Math.round((used / sub.periodCredits.granted) * 100)) : 0;
  const left = f.daysUntil(sub.currentPeriodEnd);
  const name = sub.plan ? planName(sub.plan) : sub.planName;
  return (
    <Card className="lg:col-span-2" data-testid="plan-card">
      <CardHeader title={t("billing.plan.title")}
        actions={<Badge tone={STATUS_TONE[sub.status] ?? "neutral"} dot>{t(`billing.status.${sub.status}`)}</Badge>} />
      <div className="space-y-5 px-5 pb-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-2xl font-semibold tracking-tight text-fg">{name}</p>
            <p className="mt-0.5 text-[13.5px] text-fg-3">
              <span className="font-medium text-fg-2">{f.sar(sub.priceSar)}</span> / {t(`billing.per.${sub.interval}`)} · {t("billing.plan.creditsPerCycle", { n: f.num(sub.creditsPerCycle) })}
            </p>
          </div>
          <div className="text-end text-[13px]">
            <p className="inline-flex items-center gap-1.5 text-fg-2"><CalendarClock className="size-4 text-fg-3" aria-hidden />
              {sub.status === "trialing" ? t("billing.plan.trialEnds", { date: f.day(sub.currentPeriodEnd) })
                : sub.cancelAtPeriodEnd ? t("billing.plan.endsOn", { date: f.day(sub.currentPeriodEnd) })
                : t("billing.plan.renewsOn", { date: f.day(sub.currentPeriodEnd) })}
            </p>
            <p className="text-fg-3">{t("billing.plan.daysLeft", { n: left })}</p>
          </div>
        </div>

        <div>
          <div className="mb-1.5 flex items-baseline justify-between text-[13px]">
            <span className="text-fg-2">{t("billing.plan.cycleCredits")}</span>
            <span className="tabular-nums text-fg-3"><span className="font-medium text-fg">{f.num(used)}</span> / {f.num(sub.periodCredits.granted)}</span>
          </div>
          <div className="h-2.5 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={t("billing.plan.cycleCredits")}>
            <div className={cx("h-full rounded-full transition-all", pct >= 90 ? "bg-danger" : pct >= 75 ? "bg-warning" : "bg-accent")} style={{ width: `${pct}%` }} />
          </div>
          <p className="mt-1.5 text-[12px] text-fg-3">{t("billing.plan.cycleHint", { n: f.num(sub.periodCredits.remaining), date: f.day(sub.currentPeriodEnd) })}</p>
        </div>

        {sub.status === "past_due" && <Alert tone="warning">{t("billing.plan.pastDue")}</Alert>}
        {sub.cancelAtPeriodEnd && <Alert tone="warning">{t("billing.plan.cancelScheduled", { date: f.day(sub.currentPeriodEnd) })}</Alert>}
        {sub.pendingPlan && <Alert tone="info">{t("billing.plan.pendingChange", { name: sub.pendingPlan.name, date: f.day(sub.currentPeriodEnd) })}</Alert>}

        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => document.getElementById("plans")?.scrollIntoView({ behavior: "smooth" })}>{t("billing.plan.change")}</Button>
          {sub.cancelAtPeriodEnd
            ? <Button variant="secondary" onClick={() => onRequest({ kind: "resume" })}>{t("billing.plan.keep")}</Button>
            : <Button variant="ghost" onClick={() => onRequest({ kind: "cancel", periodEnd: sub.currentPeriodEnd })}>{t("billing.plan.cancel")}</Button>}
        </div>
      </div>
    </Card>
  );
}

// ───────────────────────── Credits ─────────────────────────

function CreditsCard({ data }: { data: BillingData }) {
  const { t } = useApp();
  const f = useBillingFormat();
  const b = data.balances;
  const max = Math.max(1, ...WALLETS.map((w) => b.byWallet[w]));
  return (
    <Card data-testid="credits-card">
      <CardHeader title={<span className="inline-flex items-center gap-2"><WalletIcon className="size-4 text-fg-3" aria-hidden />{t("billing.credits.title")}</span>} />
      <div className="space-y-4 px-5 pb-5">
        <div>
          <p className="text-[34px] font-semibold leading-none tracking-tight text-fg tabular-nums" data-testid="credits-total">{f.num(b.total)}</p>
          <p className="mt-1 text-[12.5px] text-fg-3">{t("billing.credits.available")}</p>
        </div>
        <ul className="space-y-2.5">
          {WALLETS.map((w) => (
            <li key={w}>
              <div className="flex items-baseline justify-between text-[13px]">
                <span className="inline-flex items-center gap-2 text-fg-2"><span aria-hidden className="size-2.5 rounded-sm" style={{ background: WALLET_COLOR[w] }} />{t(`billing.wallet.${w}`)}</span>
                <span className="tabular-nums font-medium text-fg">{f.num(b.byWallet[w])}</span>
              </div>
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-3" aria-hidden>
                <div className="h-full rounded-full" style={{ width: `${(b.byWallet[w] / max) * 100}%`, background: WALLET_COLOR[w] }} />
              </div>
            </li>
          ))}
        </ul>
        {data.expiring.length > 0 && (
          <div className="rounded-xl bg-warning-soft px-3 py-2 text-[12.5px] text-warning">
            {data.expiring.slice(0, 2).map((e) => (
              <p key={`${e.walletType}${e.expiresAt}`}>{t("billing.credits.expiring", { n: f.num(e.credits), wallet: t(`billing.wallet.${e.walletType}`), date: f.day(e.expiresAt) })}</p>
            ))}
          </div>
        )}
        {data.packages.length > 0 && (
          <Button variant="outline" className="w-full justify-center" icon={<PackagePlus className="size-4" />}
            onClick={() => document.getElementById("topups")?.scrollIntoView({ behavior: "smooth" })}>{t("billing.credits.buy")}</Button>
        )}
      </div>
    </Card>
  );
}

// ───────────────────────── Credit usage ─────────────────────────

/** Credits used in the current billing cycle (or the last 30 days): total, pace, per day and, for organizations, per workspace. */
function UsageCard({ data }: { data: BillingData }) {
  const { t } = useApp();
  const f = useBillingFormat();
  const u = data.usage;
  const change = u.previous ? (u.used - u.previous) / u.previous : null;
  const days = useMemo(() => {
    const by = new Map(u.daily.map((d) => [d.day, d.credits]));
    const out: BarDatum[] = [];
    const start = new Date(u.since);
    const end = new Date(Math.min(Date.now(), u.until ? new Date(u.until).getTime() : Date.now()));
    for (let d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())); d <= end; d = new Date(d.getTime() + 86_400_000)) {
      const key = d.toISOString().slice(0, 10);
      const v = by.get(key) ?? 0;
      out.push({ key, label: f.day(key), value: v, display: f.num(v) });
    }
    return out.slice(-62);
  }, [u, f]);
  const max = Math.max(0, ...days.map((d) => d.value));
  return (
    <Card data-testid="usage-card">
      <CardHeader title={<span className="inline-flex items-center gap-2"><Coins className="size-4 text-fg-3" aria-hidden />{t("billing.usage.title")}</span>}
        description={data.subscription ? t("billing.usage.period", { from: f.day(u.since), to: f.day(u.until) }) : t("billing.usage.last30")}
        actions={<Link href="/analytics" className="text-[13px] font-medium text-accent hover:underline">{t("billing.usage.details")}</Link>} />
      <div className="grid gap-6 px-5 pb-5 lg:grid-cols-[1fr_1.6fr]">
        <div className="grid grid-cols-2 content-start gap-3">
          <UsageStat label={t("billing.usage.used")} value={f.num(u.used)}
            extra={change !== null && Number.isFinite(change) ? (
              <span className={cx("inline-flex items-center gap-0.5 text-[12px] font-medium", change > 0 ? "text-warning" : "text-success")}>
                {change > 0 ? <ArrowUpRight className="size-3.5" aria-hidden /> : <ArrowDownRight className="size-3.5" aria-hidden />}
                {t("billing.usage.vsPrevious", { pct: Math.abs(Math.round(change * 100)) })}
              </span>
            ) : undefined} />
          <UsageStat label={t("billing.usage.perDay")} value={f.num(u.avgPerDay)} />
          <div className="col-span-2 rounded-xl border border-border px-3 py-2.5 text-[13px] text-fg-2" data-testid="credit-runway">
            {u.daysOfCreditLeft === null ? t("billing.usage.noPace") : t("billing.usage.runway", { n: f.num(u.daysOfCreditLeft) })}
          </div>
        </div>
        <div className="min-w-0">
          <BarChart data={days} title={t("billing.usage.daily")} maxLabel={f.num(max)} height={150} emptyLabel={t("billing.usage.none")} />
        </div>
      </div>
      {u.byWorkspace.length > 1 && (
        <div className="border-t border-border px-5 py-4">
          <p className="mb-2 text-[13px] font-medium text-fg-2">{t("billing.usage.byWorkspace")}</p>
          <BreakdownBar title={t("billing.usage.byWorkspace")} format={f.num} emptyLabel={t("billing.usage.none")}
            segments={u.byWorkspace.map((w, i) => ({ key: w.id, label: w.name, value: w.credits, color: WORKSPACE_COLORS[i % WORKSPACE_COLORS.length] }))} />
        </div>
      )}
      <p className="border-t border-border px-5 py-3 text-[12px] text-fg-3">{t("billing.usage.note")}</p>
    </Card>
  );
}

const WORKSPACE_COLORS = ["var(--accent)", "#10b981", "#f59e0b", "#8b5cf6", "#0ea5e9", "#ec4899", "#64748b"];

function UsageStat({ label, value, extra }: { label: string; value: string; extra?: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-surface-2 px-3 py-2.5">
      <p className="text-[12px] text-fg-3">{label}</p>
      <p className="mt-0.5 text-xl font-semibold tabular-nums text-fg" dir="ltr">{value}</p>
      {extra}
    </div>
  );
}

// ───────────────────────── Plans ─────────────────────────

function PlansSection({ data, onRequest, pending }: { data: BillingData; onRequest: (t: RequestTarget) => void; pending: BillingRequest[] }) {
  const { t } = useApp();
  const f = useBillingFormat();
  const planName = usePlanName();
  const intervals = useMemo(() => [...new Set(data.plans.map((p) => p.interval))], [data.plans]);
  const [interval, setInterval] = useState<"month" | "year">(data.subscription?.interval ?? intervals[0] ?? "month");
  const sub = data.subscription;
  const shown = data.plans.filter((p) => intervals.length < 2 || p.interval === interval);
  const planPending = pending.some((r) => r.kind === "subscribe" || r.kind === "change_plan");
  if (!data.plans.length) return null;

  const monthly = (p: Plan) => (p.interval === "year" ? p.priceSar / 12 : p.priceSar);
  return (
    <section id="plans" aria-labelledby="plans-title" className="scroll-mt-20">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="plans-title" className="text-[16px] font-semibold text-fg">{t("billing.plans.title")}</h2>
          <p className="text-[13px] text-fg-3">{t("billing.plans.desc")}</p>
        </div>
        {intervals.length > 1 && (
          <Tabs<"month" | "year"> value={interval} onChange={setInterval} items={[{ value: "month", label: t("billing.interval.month") }, { value: "year", label: t("billing.interval.year") }]} />
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" data-testid="plans">
        {shown.map((p) => {
          const current = sub?.planId === p.id;
          const scheduled = sub?.pendingPlan?.id === p.id;
          return (
            <Card key={p.id} className={cx("flex flex-col p-5", current && "border-accent ring-2 ring-accent/20")} data-testid={`plan-${p.key}`}>
              <div className="flex items-start justify-between gap-2">
                <h3 className="text-[15px] font-semibold text-fg">{planName(p)}</h3>
                {current ? <Badge tone="accent">{t("billing.plans.current")}</Badge> : p.trialDays > 0 && !sub ? <Badge tone="info">{t("billing.plans.trial", { n: p.trialDays })}</Badge> : null}
              </div>
              <p className="mt-3 flex items-baseline gap-1">
                <span className="text-3xl font-semibold tracking-tight text-fg tabular-nums">{f.sar(p.priceSar)}</span>
                <span className="text-[13px] text-fg-3">/ {t(`billing.per.${p.interval}`)}</span>
              </p>
              {p.interval === "year" && <p className="text-[12px] text-fg-3">{t("billing.plans.perMonth", { price: f.sar(monthly(p)) })}</p>}
              <ul className="mt-4 space-y-2 text-[13.5px] text-fg-2">
                <li className="flex items-start gap-2"><Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />{t("billing.plans.credits", { n: f.num(p.creditsPerCycle), interval: t(`billing.per.${p.interval}`) })}</li>
                <li className="flex items-start gap-2"><Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />{t("billing.plans.allModels")}</li>
                {p.trialDays > 0 && <li className="flex items-start gap-2"><Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />{t("billing.plans.trialLine", { n: p.trialDays, credits: f.num(p.trialCredits) })}</li>}
              </ul>
              {p.description && <p className="mt-3 text-[12.5px] text-fg-3">{p.description}</p>}
              <div className="mt-auto pt-5">
                {current ? (
                  <Button variant="secondary" className="w-full justify-center" disabled>{t("billing.plans.yourPlan")}</Button>
                ) : scheduled ? (
                  <Button variant="secondary" className="w-full justify-center" disabled>{t("billing.plans.scheduled")}</Button>
                ) : (
                  <Button className="w-full justify-center" variant={sub ? "outline" : "primary"} disabled={planPending}
                    onClick={() => onRequest(sub ? { kind: "change_plan", plan: p, currentPriceSar: sub.priceSar, currentInterval: sub.interval } : { kind: "subscribe", plan: p })}>
                    {sub ? (sub.interval === p.interval && p.priceSar > sub.priceSar ? t("billing.plans.upgrade") : t("billing.plans.switch")) : t("billing.plans.choose")}
                  </Button>
                )}
              </div>
            </Card>
          );
        })}
      </div>
      {planPending && <p className="mt-2 text-[12.5px] text-fg-3">{t("billing.plans.pendingNote")}</p>}
    </section>
  );
}

// ───────────────────────── Top-ups ─────────────────────────

function PackagesSection({ data, onRequest, pending }: { data: BillingData; onRequest: (t: RequestTarget) => void; pending: BillingRequest[] }) {
  const { t } = useApp();
  const f = useBillingFormat();
  const planName = usePlanName();
  if (!data.packages.length) return null;
  const topupPending = pending.some((r) => r.kind === "topup");
  return (
    <section id="topups" aria-labelledby="topups-title" className="scroll-mt-20">
      <div className="mb-3">
        <h2 id="topups-title" className="text-[16px] font-semibold text-fg">{t("billing.topups.title")}</h2>
        <p className="text-[13px] text-fg-3">{t("billing.topups.desc")}</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="packages">
        {data.packages.map((p) => (
          <Card key={p.id} className="flex flex-col p-5" data-testid={`package-${p.key}`}>
            <div className="flex items-center gap-2 text-fg-3"><Coins className="size-4" aria-hidden /><span className="text-[13px] font-medium">{planName(p)}</span></div>
            <p className="mt-2 text-2xl font-semibold tracking-tight text-fg tabular-nums">{t("billing.topups.credits", { n: f.num(p.credits) })}</p>
            <p className="text-[13.5px] text-fg-2">{f.sar(p.priceSar)}</p>
            <p className="mt-1 text-[12px] text-fg-3">{p.validityDays ? t("billing.topups.validity", { n: p.validityDays }) : t("billing.topups.noExpiry")}</p>
            <Button className="mt-4 w-full justify-center" variant="outline" disabled={topupPending} onClick={() => onRequest({ kind: "topup", pkg: p })}>{t("billing.topups.buy")}</Button>
          </Card>
        ))}
      </div>
      {topupPending && <p className="mt-2 text-[12.5px] text-fg-3">{t("billing.topups.pendingNote")}</p>}
    </section>
  );
}

// ───────────────────────── Requests ─────────────────────────

function OpenRequests({ requests, onChanged }: { requests: BillingRequest[]; onChanged: () => void }) {
  const { t, locale } = useApp();
  const f = useBillingFormat();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const withdraw = async (id: string) => {
    setBusy(id); setErr(null);
    try { await api(`/api/billing/requests/${id}`, { method: "DELETE" }); onChanged(); } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  return (
    <Card className="border-info/30" data-testid="open-requests">
      <CardHeader title={<span className="inline-flex items-center gap-2"><Info className="size-4 text-info" aria-hidden />{t("billing.requests.open")}</span>}
        description={t("billing.requests.openDesc")} />
      <ul className="divide-y divide-border border-t border-border">
        {requests.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-[13.5px]">
            <div>
              <p className="font-medium text-fg">{requestLabel(t, r, locale)}</p>
              <p className="text-[12px] text-fg-3">{t("billing.requests.sentBy", { who: r.requester, date: f.dayTime(r.createdAt) })}</p>
            </div>
            <Button size="sm" variant="ghost" loading={busy === r.id} onClick={() => withdraw(r.id)}>{t("billing.requests.withdraw")}</Button>
          </li>
        ))}
      </ul>
      {err && <div className="px-5 pb-4"><Alert tone="danger">{err}</Alert></div>}
    </Card>
  );
}

function requestLabel(t: (k: string, v?: Record<string, string | number>) => string, r: BillingRequest, locale: string) {
  const ar = locale === "ar";
  return t(`billing.requests.kind.${r.kind}`, { plan: (ar && r.planNameAr) || r.planName || "", package: (ar && r.packageNameAr) || r.packageName || "" });
}

// ───────────────────────── History ─────────────────────────

function HistoryCard({ data }: { data: BillingData }) {
  const { t, locale } = useApp();
  const f = useBillingFormat();
  const decided = data.requests.filter((r) => r.status !== "pending");
  return (
    <Card data-testid="credit-history">
      <CardHeader title={t("billing.history.title")} description={t("billing.history.desc")} />
      {data.ledger.length === 0 ? <EmptyState title={t("billing.history.empty")} /> : (
        <Table>
          <thead><tr><Th>{t("billing.history.date")}</Th><Th>{t("billing.history.what")}</Th><Th>{t("billing.history.wallet")}</Th>
            <Th className="text-end">{t("billing.history.credits")}</Th><Th className="text-end">{t("billing.history.balance")}</Th></tr></thead>
          <tbody>
            {data.ledger.map((e) => (
              <tr key={e.id}>
                <Td className="whitespace-nowrap text-fg-3">{f.day(e.at)}</Td>
                <Td>{t(`billing.entry.${e.type}`)}{e.detail && <span className="block text-[12px] text-fg-3">
                  {e.detail.source === "topup"
                    ? t("billing.detail.topup", { name: (locale === "ar" && e.detail.packageNameAr) || e.detail.packageName || "" })
                    : t(`billing.detail.${e.detail.source}`, { n: e.detail.cycle ?? 1 })}</span>}</Td>
                <Td><span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-sm" style={{ background: WALLET_COLOR[e.walletType] }} />{t(`billing.wallet.${e.walletType}`)}</span></Td>
                <Td className={cx("text-end tabular-nums font-medium", e.credits < 0 ? "text-fg-2" : "text-success")} >
                  <span dir="ltr">{e.credits > 0 ? "+" : "−"}{f.num(Math.abs(e.credits))}</span>
                </Td>
                <Td className="text-end tabular-nums">{f.num(e.balanceAfter)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {decided.length > 0 && (
        <div className="border-t border-border px-5 py-4">
          <p className="mb-2 text-[13px] font-medium text-fg-2">{t("billing.requests.past")}</p>
          <ul className="space-y-1.5 text-[13px]">
            {decided.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2">
                <Badge tone={r.status === "completed" ? "success" : r.status === "declined" ? "danger" : "neutral"}>{t(`billing.requests.status.${r.status}`)}</Badge>
                <span className="text-fg">{requestLabel(t, r, locale)}</span>
                <span className="text-fg-3">· {f.day(r.decidedAt ?? r.createdAt)}</span>
                {r.status === "declined" && r.decisionNote && <span className="text-fg-3">— {r.decisionNote}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

// ───────────────────────── How billing works ─────────────────────────

function HowItWorks({ data }: { data: BillingData }) {
  const { t } = useApp();
  const v = data.validity;
  const items = [
    t("billing.how.credits"),
    t("billing.how.subscription"),
    v.purchased ? t("billing.how.purchased", { n: v.purchased }) : t("billing.how.purchasedNever"),
    t("billing.how.order"),
    t("billing.how.models"),
    t("billing.how.payment"),
  ];
  return (
    <Card className="bg-surface-2/40">
      <CardHeader title={t("billing.how.title")} />
      <ul className="grid gap-x-8 gap-y-2 px-5 pb-5 text-[13px] text-fg-2 md:grid-cols-2">
        {items.map((i) => <li key={i} className="flex gap-2"><Check className="mt-0.5 size-4 shrink-0 text-fg-3" aria-hidden />{i}</li>)}
      </ul>
    </Card>
  );
}

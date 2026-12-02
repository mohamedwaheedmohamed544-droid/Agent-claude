"use client";

import { useState } from "react";
import { useT } from "@/components/providers";
import { Card, CardHeader, ErrorState, PageHeader, Skeleton, Stat, Table, Tabs, Td, Th } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { PlansTab } from "./plans-tab";
import { PackagesTab } from "./packages-tab";
import { SettingsTab } from "./settings-tab";
import { RequestsTab } from "./requests-tab";
import { RatesTab } from "./rates-tab";
import { PreviewTab } from "./preview-tab";
import { pct, useNum, useSar } from "./shared";

type Tab = "overview" | "requests" | "preview" | "plans" | "packages" | "rates" | "settings";

interface Overview {
  settings: { version: number; creditValueSar: number; targetMargin: number };
  subscriptions: { trialing: number; active: number; pastDue: number; cancelScheduled: number; cancelledLast30d: number };
  mrrSar: number;
  byPlan: Array<{ planId: string; key: string; name: string; interval: string; live: number; mrrSar: number }>;
  outstandingCredits: Record<"subscription" | "purchased" | "promotional" | "enterprise" | "total", number>;
  last30d: { granted: number; consumed: number; expired: number; adjusted: number };
  accounts: number;
}

/** Admin panel → Billing: subscriptions and credits across customers, plans, top-up packages and commercial settings. */
export function BillingView() {
  const { t } = useT();
  const [tab, setTab] = useState<Tab>("overview");
  const pending = useApi<{ requests: unknown[] }>("/api/admin/billing/requests?status=pending", { intervalMs: 60_000 });
  const pendingCount = pending.data?.requests.length ?? 0;
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.billing")} description={t("adm.bill.desc")}
        actions={<Tabs<Tab> value={tab} onChange={setTab} items={(["overview", "requests", "preview", "plans", "packages", "rates", "settings"] as const).map((v) => ({
          value: v, label: t(`adm.bill.tab.${v}`), ...(v === "requests" && pendingCount ? { count: pendingCount } : {}) }))} />} />
      {tab === "overview" && <OverviewTab />}
      {tab === "requests" && <RequestsTab onChanged={() => void pending.reload()} />}
      {tab === "plans" && <PlansTab />}
      {tab === "packages" && <PackagesTab />}
      {tab === "preview" && <PreviewTab />}
      {tab === "rates" && <RatesTab />}
      {tab === "settings" && <SettingsTab />}
    </div>
  );
}

function OverviewTab() {
  const { t } = useT();
  const sar = useSar();
  const num = useNum();
  const { data, error, reload } = useApi<Overview>("/api/admin/billing/overview");
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton className="h-64" />;
  const s = data.subscriptions;
  return (
    <div className="space-y-6" data-testid="billing-overview">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={t("adm.bill.mrr")} value={sar(data.mrrSar)} hint={t("adm.bill.mrrHint")} />
        <Stat label={t("adm.bill.subs.active")} value={num(s.active)} tone="success" hint={s.cancelScheduled ? t("adm.bill.subs.cancelScheduled", { n: s.cancelScheduled }) : undefined} />
        <Stat label={t("adm.bill.subs.trialing")} value={num(s.trialing)} tone="info" />
        <Stat label={t("adm.bill.subs.pastDue")} value={num(s.pastDue)} tone="warning" hint={t("adm.bill.subs.cancelled30", { n: s.cancelledLast30d })} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={t("adm.bill.credits.outstanding")} value={num(data.outstandingCredits.total)} hint={t("adm.bill.credits.outstandingHint")} />
        <Stat label={t("adm.bill.credits.granted30")} value={num(data.last30d.granted)} />
        <Stat label={t("adm.bill.credits.consumed30")} value={num(data.last30d.consumed)} />
        <Stat label={t("adm.bill.credits.expired30")} value={num(data.last30d.expired)} tone="warning" />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title={t("adm.bill.byPlan")} />
          <Table>
            <thead><tr><Th>{t("adm.bill.plan")}</Th><Th>{t("adm.bill.interval")}</Th><Th className="text-end">{t("adm.bill.live")}</Th><Th className="text-end">{t("adm.bill.mrr")}</Th></tr></thead>
            <tbody>
              {data.byPlan.length === 0 && <tr><Td className="text-fg-3">{t("adm.bill.noPlans")}</Td></tr>}
              {data.byPlan.map((p) => (
                <tr key={p.planId}><Td>{p.name} <span className="text-fg-3">({p.key})</span></Td><Td>{t(`adm.bill.interval.${p.interval}`)}</Td>
                  <Td className="text-end tabular-nums">{num(p.live)}</Td><Td className="text-end tabular-nums">{sar(p.mrrSar)}</Td></tr>
              ))}
            </tbody>
          </Table>
        </Card>
        <Card>
          <CardHeader title={t("adm.bill.wallets")} description={t("adm.bill.settingsInForce", { v: data.settings.version, value: data.settings.creditValueSar, margin: pct(data.settings.targetMargin) })} />
          <Table>
            <thead><tr><Th>{t("adm.bill.wallet")}</Th><Th className="text-end">{t("adm.bill.credits")}</Th></tr></thead>
            <tbody>
              {(["subscription", "purchased", "promotional", "enterprise"] as const).map((w) => (
                <tr key={w}><Td>{t(`adm.bill.wallet.${w}`)}</Td><Td className="text-end tabular-nums">{num(data.outstandingCredits[w])}</Td></tr>
              ))}
            </tbody>
          </Table>
        </Card>
      </div>
    </div>
  );
}

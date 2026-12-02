"use client";

import Link from "next/link";
import { useState } from "react";
import { useT } from "@/components/providers";
import { Alert, Badge, Card, CardHeader, EmptyState, ErrorState, Skeleton, Stat, Table, Tabs, Td, Th } from "@/components/ui";
import { BarChart, type BarDatum } from "@/components/analytics/charts";
import { useApi } from "@/lib/client/hooks";

type Period = "1" | "7" | "30";
interface Preview {
  days: number;
  settings: { version: number; creditValueSar: number; targetMargin: number; minExecutionCredits: number };
  totals: { executions: number; calls: number; pricedCalls: number; unpricedCalls: number; freeCalls: number; costSar: number; credits: number; revenueSar: number; margin: number | null };
  daily: Array<{ day: string; credits: number; costSar: number }>;
  customers: Array<{
    kind: "organization" | "workspace"; id: string; name: string | null; internal: boolean; executions: number; calls: number; unpricedCalls: number;
    costSar: number; credits: number; revenueSar: number; margin: number | null; balance: number;
    plan: { name: string; creditsPerCycle: number; interval: string } | null; creditsPerDay: number; daysOfBalance: number | null;
  }>;
  models: Array<{ provider: string; model: string; status: "priced" | "unpriced" | "free"; calls: number; costSar: number; priceSar: number }>;
}

const n0 = (v: number) => Math.round(v).toLocaleString("en");
const sar = (v: number) => `SAR ${v < 1 ? v.toFixed(4) : v.toLocaleString("en", { maximumFractionDigits: 2 })}`;
const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);

/** What customers would have been charged in credits for their AI work, from the pricing recorded on every call. */
export function PreviewTab() {
  const { t } = useT();
  const [period, setPeriod] = useState<Period>("7");
  const { data, error, reload } = useApi<Preview>(`/api/admin/billing/preview?days=${period}`);
  if (error) return <ErrorState error={error} onRetry={reload} />;

  const bars: BarDatum[] = (() => {
    if (!data) return [];
    const by = new Map(data.daily.map((d) => [d.day, d.credits]));
    const out: BarDatum[] = [];
    for (let i = data.days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      out.push({ key: d, label: d.slice(5), value: by.get(d) ?? 0, display: n0(by.get(d) ?? 0) });
    }
    return out;
  })();

  return (
    <div className="space-y-6" data-testid="billing-preview">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <Alert tone="info" title={t("adm.bill.prev.title")}>{t("adm.bill.prev.desc")}</Alert>
        <Tabs<Period> value={period} onChange={setPeriod} items={(["1", "7", "30"] as const).map((v) => ({ value: v, label: t("adm.bill.prev.days", { n: Number(v) }) }))} />
      </div>
      {!data ? <Skeleton className="h-96" /> : (
        <>
          {data.totals.unpricedCalls > 0 && <Alert tone="warning">{t("adm.bill.prev.unpriced", { n: n0(data.totals.unpricedCalls) })}</Alert>}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <Stat label={t("adm.bill.prev.credits")} value={n0(data.totals.credits)} hint={t("adm.bill.prev.creditsHint", { n: n0(data.totals.executions) })} />
            <Stat label={t("adm.bill.prev.revenue")} value={sar(data.totals.revenueSar)} hint={t("adm.bill.prev.revenueHint", { v: data.settings.creditValueSar })} tone="success" />
            <Stat label={t("adm.bill.prev.cost")} value={sar(data.totals.costSar)} tone="warning" />
            <Stat label={t("adm.bill.prev.margin")} value={pct(data.totals.margin)} hint={t("adm.bill.prev.marginHint", { m: Math.round(data.settings.targetMargin * 100) })}
              tone={data.totals.margin !== null && data.totals.margin < data.settings.targetMargin ? "danger" : "success"} />
            <Stat label={t("adm.bill.prev.calls")} value={n0(data.totals.calls)} hint={t("adm.bill.prev.callsHint", { p: n0(data.totals.pricedCalls), f: n0(data.totals.freeCalls), u: n0(data.totals.unpricedCalls) })} />
          </div>

          <Card>
            <CardHeader title={t("adm.bill.prev.daily")} description={t("adm.bill.prev.dailyDesc")} />
            <div className="px-5 pb-5"><BarChart data={bars} title={t("adm.bill.prev.daily")} maxLabel={n0(Math.max(0, ...bars.map((b) => b.value)))} height={160} /></div>
          </Card>

          <Card>
            <CardHeader title={t("adm.bill.prev.customers")} description={t("adm.bill.prev.customersDesc")} />
            {data.customers.length === 0 ? <EmptyState title={t("adm.bill.prev.none")} /> : (
              <Table>
                <thead><tr>
                  <Th>{t("adm.bill.req.customer")}</Th><Th>{t("adm.bill.plan")}</Th><Th className="text-end">{t("adm.bill.prev.col.credits")}</Th>
                  <Th className="text-end">{t("adm.bill.prev.col.perDay")}</Th><Th className="text-end">{t("adm.bill.prev.col.balance")}</Th><Th className="text-end">{t("adm.bill.prev.col.days")}</Th>
                  <Th className="text-end">{t("adm.bill.prev.col.cost")}</Th><Th className="text-end">{t("adm.bill.prev.col.margin")}</Th>
                </tr></thead>
                <tbody>
                  {data.customers.map((c) => (
                    <tr key={`${c.kind}:${c.id}`}>
                      <Td>
                        <Link className="font-medium text-accent hover:underline" href={`/admin-panel/customers/${c.kind}/${c.id}`}>{c.name ?? c.id}</Link>
                        <div className="text-[12px] text-fg-3">{t(`adm.cust.kind.${c.kind}`)}{c.internal && <> · <Badge tone="neutral">{t("adm.bill.prev.internal")}</Badge></>}
                          {c.unpricedCalls > 0 && <> · <span className="text-warning">{t("adm.bill.prev.unpricedShort", { n: c.unpricedCalls })}</span></>}</div>
                      </Td>
                      <Td>{c.plan ? <>{c.plan.name}<div className="text-[12px] text-fg-3">{t("adm.bill.prev.planCredits", { n: n0(c.plan.creditsPerCycle), i: t(`adm.bill.interval.${c.plan.interval}`) })}</div></> : <span className="text-fg-3">—</span>}</Td>
                      <Td className="text-end tabular-nums font-medium">{n0(c.credits)}</Td>
                      <Td className="text-end tabular-nums">{n0(c.creditsPerDay)}</Td>
                      <Td className="text-end tabular-nums">{n0(c.balance)}</Td>
                      <Td className={`text-end tabular-nums ${c.daysOfBalance !== null && c.daysOfBalance < 7 ? "text-danger font-medium" : ""}`}>{c.daysOfBalance === null ? "—" : n0(c.daysOfBalance)}</Td>
                      <Td className="text-end tabular-nums">{sar(c.costSar)}</Td>
                      <Td className="text-end tabular-nums">{pct(c.margin)}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>

          <Card>
            <CardHeader title={t("adm.bill.prev.models")} description={t("adm.bill.prev.modelsDesc")} />
            {data.models.length === 0 ? <EmptyState title={t("adm.bill.prev.none")} /> : (
              <Table>
                <thead><tr><Th>{t("adm.bill.calc.model")}</Th><Th>{t("adm.bill.status")}</Th><Th className="text-end">{t("adm.bill.prev.col.calls")}</Th>
                  <Th className="text-end">{t("adm.bill.prev.col.cost")}</Th><Th className="text-end">{t("adm.bill.prev.col.price")}</Th></tr></thead>
                <tbody>
                  {data.models.map((m) => (
                    <tr key={`${m.provider}/${m.model}/${m.status}`}>
                      <Td><bdi className="font-mono text-[12.5px]">{m.provider} · {m.model}</bdi></Td>
                      <Td><Badge tone={m.status === "priced" ? "success" : m.status === "free" ? "neutral" : "warning"}>{t(`adm.bill.prev.status.${m.status}`)}</Badge></Td>
                      <Td className="text-end tabular-nums">{n0(m.calls)}</Td>
                      <Td className="text-end tabular-nums">{sar(m.costSar)}</Td>
                      <Td className="text-end tabular-nums">{sar(m.priceSar)}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
    </div>
  );
}

"use client";

import { Cpu } from "lucide-react";
import { Card, CardHeader, EmptyState, Table, Td, Th, cx } from "@/components/ui";
import { useT } from "@/components/providers";
import { BreakdownBar, OutcomeBar } from "@/components/analytics/charts";
import { useFormat } from "@/components/analytics/format";

/** Model usage, tool results and API requests (platform-wide or for one customer). Admin panel only. */
export interface UsageData {
  days: number;
  models: Array<{ provider: string; model: string; calls: number; tokens: number; costUsd: number; failures: number; fallbacks: number; avgLatencyMs: number; priced: boolean }>;
  costPerCompletedTask: number | null;
  tools: Array<{ tool: string; calls: number; succeeded: number; failed: number; gated: number; avgMs: number }>;
  api: { requests: number; serverErrors: number; clientErrors: number; avgMs: number };
}
type AnalyticsData = UsageData;

export function ModelsCard({ data }: { data: AnalyticsData }) {
  const { t } = useT();
  const f = useFormat();
  return (
    <Card className="min-w-0">
      <CardHeader title={t("analytics.models.title")} description={t("analytics.models.desc")}
        actions={data.costPerCompletedTask !== null ? <span className="text-[12.5px] text-fg-3">{t("analytics.models.perTask")} <b className="tabular-nums text-fg">{f.usd(data.costPerCompletedTask)}</b></span> : undefined} />
      {data.models.length === 0 ? <EmptyState icon={<Cpu className="size-5" />} title={t("analytics.models.empty")} /> : (
        <Table>
          <caption className="sr-only">{t("analytics.models.title")}</caption>
          <thead><tr>
            <Th>{t("analytics.col.provider")}</Th><Th>{t("analytics.col.model")}</Th><Th className="text-end">{t("analytics.col.calls")}</Th><Th className="text-end">{t("analytics.col.tokens")}</Th>
            <Th className="text-end">{t("analytics.col.cost")}</Th><Th className="text-end">{t("analytics.col.failures")}</Th>
            <Th className="text-end">{t("analytics.col.fallbacks")}</Th><Th className="text-end">{t("analytics.col.latency")}</Th>
          </tr></thead>
          <tbody>
            {data.models.map((m) => (
              <tr key={`${m.provider}:${m.model}`}>
                <Td className="text-[13px] text-fg-2">{t(`analytics.provider.${m.provider}`)}</Td>
                <Td className="font-mono text-[13px] text-fg" ><span dir="ltr">{m.model}</span></Td>
                <Td className="text-end tabular-nums">{f.num(m.calls)}</Td>
                <Td className="text-end tabular-nums">{f.compact(m.tokens)}</Td>
                <Td className="text-end tabular-nums">{m.priced ? f.usd(m.costUsd) : <span className="text-warning" title={t("analytics.models.unpricedHint")}>{t("analytics.models.unpriced")}</span>}</Td>
                <Td className={cx("text-end tabular-nums", m.failures > 0 && "text-danger")}>{f.num(m.failures)}</Td>
                <Td className="text-end tabular-nums">{f.num(m.fallbacks)}</Td>
                <Td className="text-end tabular-nums">{m.avgLatencyMs ? `${f.num(m.avgLatencyMs)} ms` : "—"}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

export function ToolsCard({ data }: { data: AnalyticsData }) {
  const { t } = useT();
  const f = useFormat();
  return (
    <Card>
      <CardHeader title={t("analytics.tools.title")} description={t("analytics.tools.desc")} />
      {data.tools.length === 0 ? <EmptyState title={t("analytics.tools.empty")} /> : (
        <>
          <Table>
            <caption className="sr-only">{t("analytics.tools.title")}</caption>
            <thead><tr>
              <Th>{t("analytics.col.tool")}</Th><Th className="text-end">{t("analytics.col.calls")}</Th><Th className="text-end">{t("analytics.col.succeeded")}</Th>
              <Th className="text-end">{t("analytics.col.failed")}</Th><Th className="text-end">{t("analytics.col.gated")}</Th><Th className="text-end">{t("analytics.col.avgMs")}</Th><Th><span className="sr-only">{t("analytics.col.mix")}</span></Th>
            </tr></thead>
            <tbody>
              {data.tools.map((x) => (
                <tr key={x.tool}>
                  <Td className="font-mono text-[13px] text-fg">{x.tool}</Td>
                  <Td className="text-end tabular-nums">{f.num(x.calls)}</Td>
                  <Td className="text-end tabular-nums text-success">{f.num(x.succeeded)}</Td>
                  <Td className={cx("text-end tabular-nums", x.failed > 0 && "text-danger")}>{f.num(x.failed)}</Td>
                  <Td className={cx("text-end tabular-nums", x.gated > 0 && "text-warning")}>{f.num(x.gated)}</Td>
                  <Td className="text-end tabular-nums whitespace-nowrap">{f.ms(x.avgMs)}</Td>
                  <Td><OutcomeBar parts={[
                    { value: x.succeeded, className: "bg-success" }, { value: x.failed, className: "bg-danger" },
                    { value: x.gated, className: "bg-warning" }, { value: Math.max(0, x.calls - x.succeeded - x.failed - x.gated), className: "bg-border-strong" },
                  ]} /></Td>
                </tr>
              ))}
            </tbody>
          </Table>
          <p className="px-5 py-3 text-[12px] text-fg-3">{t("analytics.tools.gatedNote")}</p>
        </>
      )}
    </Card>
  );
}

export function ApiCard({ data }: { data: AnalyticsData }) {
  const { t } = useT();
  const f = useFormat();
  const a = data.api;
  const srv = a.requests ? a.serverErrors / a.requests : null;
  const cli = a.requests ? a.clientErrors / a.requests : null;
  const ok = a.requests - a.serverErrors - a.clientErrors;
  return (
    <Card>
      <CardHeader title={t("analytics.api.title")} description={t("analytics.api.desc")} />
      <div className="space-y-5 px-5 pb-5">
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Metric label={t("analytics.api.requests")} value={f.num(a.requests)} />
          <Metric label={t("analytics.api.serverErrors")} value={f.pct(srv)} sub={f.num(a.serverErrors)} tone={a.serverErrors > 0 ? "text-danger" : undefined} />
          <Metric label={t("analytics.api.clientErrors")} value={f.pct(cli)} sub={f.num(a.clientErrors)} tone={cli && cli > 0.1 ? "text-warning" : undefined} />
          <Metric label={t("analytics.api.avg")} value={f.ms(a.requests ? a.avgMs : null)} />
        </dl>
        <BreakdownBar title={t("analytics.api.title")} emptyLabel={t("analytics.api.empty")} segments={[
          { key: "ok", label: t("analytics.api.ok"), value: Math.max(0, ok), color: "var(--success)" },
          { key: "4xx", label: t("analytics.api.clientErrors"), value: a.clientErrors, color: "var(--warning)" },
          { key: "5xx", label: t("analytics.api.serverErrors"), value: a.serverErrors, color: "var(--danger)" },
        ]} />
      </div>
    </Card>
  );
}

function Metric({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[12px] text-fg-3">{label}</dt>
      <dd className={cx("mt-0.5 text-lg font-semibold tabular-nums text-fg", tone)}>{value}{sub && <span className="ms-1.5 text-[12px] font-normal text-fg-3">({sub})</span>}</dd>
    </div>
  );
}

"use client";

import { useMemo, useState } from "react";
import { AlertTriangle, BarChart3, Clock, Gauge, Hash, ListChecks, Zap } from "lucide-react";
import { AgentAvatar, Card, CardHeader, EmptyState, ErrorState, PageHeader, Skeleton, Stat, Table, Tabs, Td, Th, cx } from "@/components/ui";
import { useApp } from "@/components/providers";
import { useApi } from "@/lib/client/hooks";
import { BarChart, BreakdownBar, Meter, STATUS_COLOR, type BarDatum } from "./charts";
import { successRate, tOr, useFormat } from "./format";
import { AgentQualityCard } from "./agent-quality";
import { OptimizerCard } from "./optimizer-card";

interface AnalyticsData {
  days: number;
  totals: { promptTokens: number; completionTokens: number; totalTokens: number; calls: number; failedCalls: number; avgLatencyMs: number };
  daily: Array<{ day: string; inputTokens: number; outputTokens: number; tokens: number; calls: number }>;
  categories: Array<{ category: string; tokens: number; calls: number }>;
  tokensPerCompletedTask: number | null;
  tasks: Array<{ status: string; n: number }>;
  agents: Array<{ agent: string; steps: number; completed: number; failed: number; tokens: number }>;
  tools: Array<{ tool: string; calls: number; succeeded: number; failed: number; gated: number; avgMs: number }>;
  approvals: Array<{ status: string; n: number }>;
  api: { requests: number; serverErrors: number; clientErrors: number; avgMs: number };
  durations: { avgTaskSeconds: number; p90TaskSeconds: number };
}

type Period = "7" | "30" | "90";
type Metric = "tokens" | "inputTokens" | "outputTokens" | "calls";

const TASK_STATUSES = ["completed", "running", "planned", "waiting_approval", "paused", "failed", "cancelled", "draft"];
const APPROVAL_STATUSES = ["approved", "executing", "executed", "failed", "pending", "rejected", "expired", "superseded"];
const CATEGORY_ORDER = ["agent_work", "coordination", "skills", "knowledge", "research", "meetings", "other"];
const CATEGORY_COLOR: Record<string, string> = {
  agent_work: "var(--accent)", coordination: "#8b5cf6", skills: "#0ea5e9", knowledge: "#10b981", research: "#f59e0b", meetings: "#ec4899", other: "var(--text-3)",
};

/** Builds the full list of UTC days in the period so missing days render as zero, not gaps. */
function fillDays(days: number, rows: AnalyticsData["daily"]) {
  const by = new Map(rows.map((r) => [r.day, r]));
  const out: AnalyticsData["daily"] = [];
  const now = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    const key = d.toISOString().slice(0, 10);
    out.push(by.get(key) ?? { day: key, inputTokens: 0, outputTokens: 0, tokens: 0, calls: 0 });
  }
  return out;
}

export function AnalyticsDashboard() {
  const { t } = useApp();
  const f = useFormat();
  const [period, setPeriod] = useState<Period>("30");
  const [metric, setMetric] = useState<Metric>("tokens");
  const { data, error, loading, reload } = useApi<AnalyticsData>(`/api/analytics?days=${period}`);

  const daily = useMemo(() => (data ? fillDays(data.days, data.daily) : []), [data]);
  const fmtMetric = (m: Metric, v: number) => (m === "calls" ? f.num(v) : f.compact(v));
  const bars: BarDatum[] = daily.map((d) => ({ key: d.day, label: f.day(d.day), value: d[metric] ?? 0, display: fmtMetric(metric, d[metric] ?? 0) }));
  const maxVal = Math.max(0, ...bars.map((b) => b.value));

  const tot = data?.totals;
  const failRate = tot && tot.calls ? tot.failedCalls / tot.calls : null;
  const tokens = tot ? tot.totalTokens ?? tot.promptTokens + tot.completionTokens : 0;

  return (
    <>
      <PageHeader
        icon={<BarChart3 className="size-5" />}
        title={t("nav.analytics")}
        description={t("analytics.subtitle")}
        actions={
          <Tabs<Period> value={period} onChange={setPeriod} items={[
            { value: "7", label: t("analytics.period.days", { n: 7 }) },
            { value: "30", label: t("analytics.period.days", { n: 30 }) },
            { value: "90", label: t("analytics.period.days", { n: 90 }) },
          ]} />
        }
      />

      {error && <div className="mb-4"><ErrorState error={error} onRetry={reload} /></div>}

      <section aria-label={t("analytics.overview")} className={cx("grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6", loading && data && "opacity-70 transition-opacity")}>
        {!data ? Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-[104px] rounded-2xl" />) : (
          <>
            <Stat label={t("analytics.stat.calls")} value={f.num(tot!.calls)} icon={<Zap className="size-4" />} />
            <Stat label={t("analytics.stat.tokens")} value={f.compact(tokens)} icon={<Hash className="size-4" />} tone="info"
              hint={t("analytics.stat.tokensHint", { p: f.compact(tot!.promptTokens), c: f.compact(tot!.completionTokens) })} />
            <Stat label={t("analytics.stat.perTask")} value={f.compact(data.tokensPerCompletedTask)} icon={<ListChecks className="size-4" />} tone="accent"
              hint={t("analytics.stat.perTaskHint")} />
            <Stat label={t("analytics.stat.failRate")} value={f.pct(failRate)} icon={<AlertTriangle className="size-4" />}
              tone={failRate && failRate > 0.05 ? "danger" : "success"} hint={t("analytics.stat.failHint", { n: f.num(tot!.failedCalls) })} />
            <Stat label={t("analytics.stat.latency")} value={f.ms(tot!.calls ? tot!.avgLatencyMs : null)} icon={<Gauge className="size-4" />} tone="neutral" />
            <Stat label={t("analytics.stat.taskDuration")} value={f.ms(data.durations.avgTaskSeconds ? data.durations.avgTaskSeconds * 1000 : null)}
              icon={<Clock className="size-4" />} tone="neutral"
              hint={data.durations.p90TaskSeconds ? t("analytics.stat.p90", { v: f.ms(data.durations.p90TaskSeconds * 1000) }) : undefined} />
          </>
        )}
      </section>

      <div className="mt-6 grid gap-6 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader
            title={t(`analytics.daily.${metric}`)}
            description={t("analytics.daily.desc", { n: period })}
            actions={
              <Tabs<Metric> value={metric} onChange={setMetric} items={[
                { value: "tokens", label: t("analytics.metric.tokens") },
                { value: "inputTokens", label: t("analytics.metric.input") },
                { value: "outputTokens", label: t("analytics.metric.output") },
                { value: "calls", label: t("analytics.metric.calls") },
              ]} />
            }
            className="flex-col sm:flex-row"
          />
          <div className="px-5 pb-5 pt-2">
            {!data ? <Skeleton className="h-[200px]" /> : (
              <BarChart data={bars} title={`${t(`analytics.daily.${metric}`)} — ${t("analytics.period.days", { n: period })}`}
                maxLabel={fmtMetric(metric, maxVal)} />
            )}
            {data && <p className="mt-3 text-[12px] text-fg-3">{t("analytics.tokenNote")}</p>}
          </div>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader title={t("analytics.categories.title")} description={t("analytics.categories.desc")} />
            <div className="px-5 pb-5">
              {!data ? <Skeleton className="h-24" /> : (
                <BreakdownBar title={t("analytics.categories.title")} emptyLabel={t("analytics.categories.empty")} format={f.compact} singleColumn
                  segments={[...data.categories].sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category))
                    .map((c) => ({ key: c.category, label: t(`usage.category.${c.category}`), value: c.tokens, color: CATEGORY_COLOR[c.category] ?? "var(--text-3)" }))} />
              )}
            </div>
          </Card>
          <Card>
            <CardHeader title={t("analytics.tasks.title")} description={t("analytics.tasks.desc")} />
            <div className="px-5 pb-5">
              {!data ? <Skeleton className="h-24" /> : (
                <BreakdownBar title={t("analytics.tasks.title")} emptyLabel={t("analytics.tasks.empty")}
                  segments={orderedSegments(TASK_STATUSES, data.tasks, (s) => t(`status.${s}`))} />
              )}
            </div>
          </Card>
          <Card>
            <CardHeader title={t("analytics.approvals.title")} description={t("analytics.approvals.desc")} />
            <div className="px-5 pb-5">
              {!data ? <Skeleton className="h-24" /> : (
                <BreakdownBar title={t("analytics.approvals.title")} emptyLabel={t("analytics.approvals.empty")}
                  segments={orderedSegments(APPROVAL_STATUSES, data.approvals, (s) => t(`status.${s}`))} />
              )}
            </div>
          </Card>
        </div>
      </div>

      {data && (
        <div className="mt-6 grid gap-6 xl:grid-cols-2">
          <AgentsCard data={data} />
          <AgentQualityCard />
          <OptimizerCard />
        </div>
      )}
    </>
  );
}

function orderedSegments(order: string[], rows: Array<{ status: string; n: number }>, label: (s: string) => string) {
  const by = new Map(rows.map((r) => [r.status, r.n]));
  const keys = [...order.filter((s) => by.has(s)), ...rows.map((r) => r.status).filter((s) => !order.includes(s))];
  return keys.map((s) => ({ key: s, label: label(s), value: by.get(s) ?? 0, color: STATUS_COLOR[s] ?? "var(--text-3)" }));
}

function AgentsCard({ data }: { data: AnalyticsData }) {
  const { t } = useApp();
  const f = useFormat();
  return (
    <Card>
      <CardHeader title={t("analytics.agents.title")} description={t("analytics.agents.desc")} />
      {data.agents.length === 0 ? <EmptyState title={t("analytics.agents.empty")} /> : (
        <Table>
          <caption className="sr-only">{t("analytics.agents.title")}</caption>
          <thead><tr>
            <Th>{t("analytics.col.agent")}</Th><Th className="text-end">{t("analytics.col.tokens")}</Th><Th className="text-end">{t("analytics.col.steps")}</Th>
            <Th className="text-end">{t("analytics.col.completed")}</Th><Th className="text-end">{t("analytics.col.failed")}</Th><Th>{t("analytics.col.successRate")}</Th>
          </tr></thead>
          <tbody>
            {data.agents.map((a) => {
              const r = successRate(a.completed, a.failed);
              const name = tOr(t, `agent.${a.agent}`, a.agent);
              return (
                <tr key={a.agent}>
                  <Td><span className="inline-flex items-center gap-2 whitespace-nowrap text-fg"><AgentAvatar slug={a.agent} size="sm" />{name}</span></Td>
                  <Td className="text-end tabular-nums" ><span title={f.num(a.tokens)}>{f.compact(a.tokens)}</span></Td>
                  <Td className="text-end tabular-nums">{f.num(a.steps)}</Td>
                  <Td className="text-end tabular-nums">{f.num(a.completed)}</Td>
                  <Td className={cx("text-end tabular-nums", a.failed > 0 && "text-danger")}>{f.num(a.failed)}</Td>
                  <Td>
                    <span className="inline-flex items-center gap-2 whitespace-nowrap">
                      <Meter value={r} tone={r == null ? "accent" : r >= 0.9 ? "success" : r < 0.7 ? "danger" : "warning"} label={`${name}: ${f.pct(r)}`} />
                      <span className="text-[12.5px] tabular-nums">{f.pct(r)}</span>
                    </span>
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

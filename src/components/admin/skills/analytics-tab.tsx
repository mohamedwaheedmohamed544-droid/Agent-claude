"use client";

import Link from "next/link";
import { useState } from "react";
import { Activity, Clock, Gauge, Wallet } from "lucide-react";
import { useT } from "@/components/providers";
import { Badge, Card, CardHeader, ErrorState, Select, Skeleton, Stat, Table, Td, Th } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { Mono, pct, useNum, useUsd, type Usage } from "./shared";

interface Analytics {
  days: number; perSkill: Usage[]; failures: Array<{ key: string; errorKind: string; n: number }>;
  daily: Array<{ day: string; runs: number; costUsd: number }>; gaps: { signals: number; workspaces: number };
  factory: { imports: number; rejected: number; generations: number; generationCost: number };
  savings?: { indexTokens: number; tierUsd: number; downgrades: number };
  workspaceSkills?: { runs: number; workspaces: number; costUsd: number } | null;
}
type SortKey = "runs" | "successRate" | "costUsd" | "avgMs" | "failed";

/** Performance Analytics: aggregates across workspaces only (runs, outcomes, latency, tokens, cost) — never content. */
export function AnalyticsTab() {
  const { t, locale } = useT();
  const usd = useUsd();
  const num = useNum();
  const [days, setDays] = useState(30);
  const [sort, setSort] = useState<SortKey>("runs");
  const { data, error, reload } = useApi<Analytics>(`/api/admin/skills/analytics?days=${days}`);
  if (error) return <ErrorState error={error} onRetry={reload} />;

  const totals = data?.perSkill.reduce((a, s) => ({ runs: a.runs + s.runs, ok: a.ok + s.succeeded, judged: a.judged + s.succeeded + s.failed + s.invalid, cost: a.cost + s.costUsd, ms: a.ms + (s.avgMs ?? 0) * s.runs }), { runs: 0, ok: 0, judged: 0, cost: 0, ms: 0 });
  const max = Math.max(1, ...(data?.daily.map((d) => d.runs) ?? [1]));
  const rows = [...(data?.perSkill ?? [])].sort((a, b) => (Number(b[sort] ?? -1) - Number(a[sort] ?? -1)));
  const dayLabel = (d: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar" : "en", { month: "short", day: "numeric" }).format(new Date(`${d}T00:00:00Z`));

  return (
    <div className="space-y-6" data-testid="skills-analytics">
      <div className="flex justify-end">
        <Select aria-label={t("adm.sk.an.window")} value={String(days)} onChange={(e) => setDays(Number(e.target.value))} className="w-auto">
          {[7, 30, 90, 365].map((d) => <option key={d} value={d}>{t("adm.sk.an.days", { n: d })}</option>)}
        </Select>
      </div>
      {!data || !totals ? <Skeleton className="h-64" /> : (<>
        {data.workspaceSkills && data.workspaceSkills.runs > 0 && <p className="text-[13px] text-fg-2" data-testid="skills-workspace-runs">{t("adm.sk.an.wsSkills", { runs: num(data.workspaceSkills.runs), n: data.workspaceSkills.workspaces, usd: usd(data.workspaceSkills.costUsd) })}</p>}
        {data.savings && <p className="text-[13px] text-fg-2" data-testid="skills-savings">{t("adm.sk.an.savings", { tokens: num(data.savings.indexTokens), usd: usd(data.savings.tierUsd), n: data.savings.downgrades })}</p>}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label={t("adm.sk.an.runs")} value={num(totals.runs)} icon={<Activity className="size-4" />} hint={t("adm.sk.an.skillsUsed", { n: data.perSkill.length })} />
          <Stat label={t("adm.sk.an.success")} value={totals.judged ? `${Math.round((totals.ok / totals.judged) * 1000) / 10}%` : "—"} icon={<Gauge className="size-4" />} tone="success" />
          <Stat label={t("adm.sk.an.cost")} value={usd(totals.cost)} icon={<Wallet className="size-4" />} tone="neutral" />
          <Stat label={t("adm.sk.an.latency")} value={totals.runs ? `${num(Math.round(totals.ms / totals.runs))} ms` : "—"} icon={<Clock className="size-4" />} tone="info" />
        </div>

        <Card>
          <CardHeader title={t("adm.sk.an.daily")} />
          {!data.daily.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.an.noRuns")}</p> : (
            <div className="flex h-40 items-end gap-1 overflow-x-auto px-5 pb-5" role="img" aria-label={t("adm.sk.an.daily")}>
              {data.daily.map((d) => (
                <div key={d.day} className="flex min-w-[14px] flex-1 flex-col items-center gap-1" title={`${dayLabel(d.day)}: ${d.runs} · ${usd(d.costUsd)}`}>
                  <div className="w-full rounded-t bg-accent/70" style={{ height: `${Math.max(4, (d.runs / max) * 120)}px` }} />
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <CardHeader title={t("adm.sk.an.perSkill")} description={t("adm.sk.an.perSkillDesc")} actions={
            <Select aria-label={t("adm.sk.lib.sort")} value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="w-auto">
              {(["runs", "successRate", "costUsd", "avgMs", "failed"] as const).map((k) => <option key={k} value={k}>{t(`adm.sk.an.sort.${k}`)}</option>)}
            </Select>} />
          {!rows.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.an.noRuns")}</p> : (
            <Table>
              <thead><tr>
                <Th>{t("adm.sk.col.skill")}</Th><Th>{t("adm.sk.an.runs")}</Th><Th>{t("adm.sk.an.success")}</Th><Th>{t("adm.sk.an.failures")}</Th>
                <Th>{t("adm.sk.an.latency")}</Th><Th>{t("adm.sk.an.tokens")}</Th><Th>{t("adm.sk.an.cost")}</Th><Th>{t("adm.sk.an.reach")}</Th>
              </tr></thead>
              <tbody>{rows.map((s) => (
                <tr key={s.key} data-testid="analytics-row">
                  <Td><Link className="hover:text-accent hover:underline" href={`/admin-panel/skills/${s.key}?section=usage`}><Mono>{s.key}</Mono></Link></Td>
                  <Td className="tabular-nums">{num(s.runs)}</Td>
                  <Td><Badge tone={s.successRate === null ? "neutral" : s.successRate >= 90 ? "success" : s.successRate >= 70 ? "warning" : "danger"}>{pct(s.successRate)}</Badge></Td>
                  <Td className="text-[12.5px] tabular-nums">{t("adm.sk.an.failLine", { f: s.failed, i: s.invalid, b: s.blocked, r: s.retries })}</Td>
                  <Td className="tabular-nums text-[12.5px]">{s.avgMs !== null ? `${num(s.avgMs)} ms` : "—"}</Td>
                  <Td className="tabular-nums text-[12.5px]">{num(s.inputTokens)} / {num(s.outputTokens)}</Td>
                  <Td className="tabular-nums text-[12.5px]">{usd(s.costUsd)}</Td>
                  <Td className="text-[12.5px]">{t("adm.sk.an.reachLine", { ws: s.workspaces, agents: s.agents })}</Td>
                </tr>
              ))}</tbody>
            </Table>
          )}
        </Card>

        <div className="grid gap-6 xl:grid-cols-2">
          <Card>
            <CardHeader title={t("adm.sk.an.failureKinds")} />
            {!data.failures.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.an.noFailures")}</p> : (
              <Table>
                <thead><tr><Th>{t("adm.sk.col.skill")}</Th><Th>{t("adm.sk.an.kind")}</Th><Th>{t("adm.sk.an.count")}</Th></tr></thead>
                <tbody>{data.failures.map((f, i) => <tr key={i}><Td><Mono>{f.key}</Mono></Td><Td><Mono>{f.errorKind}</Mono></Td><Td className="tabular-nums">{f.n}</Td></tr>)}</tbody>
              </Table>
            )}
          </Card>
          <Card>
            <CardHeader title={t("adm.sk.an.factory")} />
            <dl className="grid grid-cols-2 gap-4 px-5 pb-5 text-sm">
              <div><dt className="text-fg-3">{t("adm.sk.an.imports")}</dt><dd className="text-lg font-semibold tabular-nums text-fg">{num(data.factory.imports)}</dd></div>
              <div><dt className="text-fg-3">{t("adm.sk.an.rejected")}</dt><dd className="text-lg font-semibold tabular-nums text-fg">{num(data.factory.rejected)}</dd></div>
              <div><dt className="text-fg-3">{t("adm.sk.an.generations")}</dt><dd className="text-lg font-semibold tabular-nums text-fg">{num(data.factory.generations)}</dd></div>
              <div><dt className="text-fg-3">{t("adm.sk.an.generationCost")}</dt><dd className="text-lg font-semibold tabular-nums text-fg">{usd(data.factory.generationCost)}</dd></div>
              <div className="col-span-2"><dt className="text-fg-3">{t("adm.sk.an.gaps")}</dt><dd className="text-fg">{t("adm.sk.an.gapsLine", { signals: data.gaps.signals, ws: data.gaps.workspaces })}</dd></div>
            </dl>
          </Card>
        </div>
      </>)}
    </div>
  );
}

"use client";

import Link from "next/link";
import { Activity, CheckCircle2, ClipboardCheck, FileEdit, Layers, Lightbulb, Library, Wallet } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, Skeleton, Stat, Table, Td, Th } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { useDate } from "../audit-table";
import { LIFECYCLES, Mono, StageBadge, useNum, useUsd } from "./shared";
import type { SkillTab } from "./skills-center";

interface Overview {
  totals: { global: number; workspace: number; enabled: number; executable: number; domains: number; byLifecycle: Record<string, number> };
  pending: Array<{ key: string; name: string; version: number; stage: string; createdAt: string }>;
  drafts: number; recommendations: number;
  runs7d: { runs: number; succeeded: number; cost: number; workspaces: number };
  recentReviews: Array<{ key: string; version: number; fromStage: string; toStage: string; decision: string; actor: string; createdAt: string }>;
  settings: { billingWorkspaceId: string | null; discoveryEnabled: boolean; autoSelect: number; suggest: number; maxIndex: number };
}

export function OverviewTab({ onNavigate }: { onNavigate: (tab: SkillTab, extra?: Record<string, string>) => void }) {
  const { t } = useT();
  const fmt = useDate();
  const usd = useUsd();
  const num = useNum();
  const { data, error, reload } = useApi<Overview>("/api/admin/skills?view=overview");
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton className="h-64" />;
  const rate = data.runs7d.runs ? Math.round((data.runs7d.succeeded / data.runs7d.runs) * 1000) / 10 : null;

  return (
    <div className="space-y-6" data-testid="skills-overview">
      {!data.settings.billingWorkspaceId && (
        <Alert tone="warning" title={t("adm.sk.ov.noBilling")}
          action={<Button size="sm" variant="outline" onClick={() => onNavigate("configuration")}>{t("adm.sk.tab.configuration")}</Button>}>
          {t("adm.sk.ov.noBillingBody")}
        </Alert>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="skills-totals">
        <Stat label={t("adm.sk.ov.global")} value={num(data.totals.global)} icon={<Library className="size-4" />}
          hint={t("adm.sk.ov.globalHint", { enabled: data.totals.enabled, executable: data.totals.executable })} />
        <Stat label={t("adm.sk.ov.active")} value={num(data.totals.byLifecycle.active ?? 0)} tone="success" icon={<CheckCircle2 className="size-4" />}
          hint={t("adm.sk.ov.workspaceSkills", { n: data.totals.workspace })} />
        <Stat label={t("adm.sk.ov.pending")} value={num(data.pending.length)} tone={data.pending.length ? "warning" : "success"} icon={<ClipboardCheck className="size-4" />}
          hint={t("adm.sk.ov.drafts", { n: data.drafts })} />
        <Stat label={t("adm.sk.ov.domains")} value={num(data.totals.domains)} tone="info" icon={<Layers className="size-4" />} />
        <Stat label={t("adm.sk.ov.runs7d")} value={num(data.runs7d.runs)} icon={<Activity className="size-4" />}
          hint={t("adm.sk.ov.runsHint", { rate: rate === null ? "—" : `${rate}%`, ws: data.runs7d.workspaces })} />
        <Stat label={t("adm.sk.ov.cost7d")} value={usd(data.runs7d.cost)} icon={<Wallet className="size-4" />} tone="neutral" />
        <Stat label={t("adm.sk.ov.recommendations")} value={num(data.recommendations)} icon={<Lightbulb className="size-4" />} tone={data.recommendations ? "warning" : "neutral"} />
        <Stat label={t("adm.sk.ov.discovery")} value={data.settings.discoveryEnabled ? t("adm.sk.on") : t("adm.sk.off")} icon={<FileEdit className="size-4" />}
          tone={data.settings.discoveryEnabled ? "success" : "danger"} hint={t("adm.sk.ov.thresholds", { a: data.settings.autoSelect, s: data.settings.suggest })} />
      </div>

      <Card>
        <CardHeader title={t("adm.sk.ov.lifecycle")} description={t("adm.sk.ov.lifecycleDesc")} />
        <div className="flex flex-wrap gap-2 px-5 pb-5" data-testid="skills-lifecycle">
          {LIFECYCLES.map((l) => (
            <button key={l} type="button" onClick={() => onNavigate("library", { lifecycle: l })} className="inline-flex items-center gap-2 rounded-xl border border-border px-3 py-2 text-[13px] hover:bg-surface-2">
              <StageBadge stage={l} /><span className="font-semibold tabular-nums text-fg">{num(data.totals.byLifecycle[l] ?? 0)}</span>
            </button>
          ))}
        </div>
      </Card>

      <div className="grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title={t("adm.sk.ov.queue")} description={t("adm.sk.ov.queueDesc")} />
          {!data.pending.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.ov.queueEmpty")}</p> : (
            <Table>
              <thead><tr><Th>{t("adm.sk.col.skill")}</Th><Th>{t("adm.sk.col.version")}</Th><Th>{t("adm.sk.col.stage")}</Th><Th>{t("adm.sk.col.since")}</Th></tr></thead>
              <tbody>{data.pending.map((p) => (
                <tr key={`${p.key}-${p.version}`} data-testid="pending-row">
                  <Td><Link className="font-medium text-fg hover:text-accent hover:underline" href={`/admin-panel/skills/${p.key}?section=governance`}><bdi>{p.name}</bdi></Link><Mono className="block text-fg-3">{p.key}</Mono></Td>
                  <Td className="tabular-nums">v{p.version}</Td>
                  <Td><StageBadge stage={p.stage} /></Td>
                  <Td className="whitespace-nowrap text-[12.5px]">{fmt(p.createdAt)}</Td>
                </tr>
              ))}</tbody>
            </Table>
          )}
        </Card>
        <Card>
          <CardHeader title={t("adm.sk.ov.recent")} actions={<Link href="/admin-panel/audit" className="text-sm font-medium text-accent hover:underline">{t("adm.nav.audit")}</Link>} />
          {!data.recentReviews.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.ov.recentEmpty")}</p> : (
            <Table>
              <thead><tr><Th>{t("adm.sk.col.when")}</Th><Th>{t("adm.sk.col.skill")}</Th><Th>{t("adm.sk.col.decision")}</Th><Th>{t("adm.sk.col.transition")}</Th></tr></thead>
              <tbody>{data.recentReviews.map((r, i) => (
                <tr key={i}>
                  <Td className="whitespace-nowrap text-[12.5px]">{fmt(r.createdAt)}</Td>
                  <Td><Link className="hover:text-accent hover:underline" href={`/admin-panel/skills/${r.key}?section=reviews`}><Mono>{r.key}</Mono></Link> <span className="text-fg-3">v{r.version}</span></Td>
                  <Td><Badge tone={decisionTone(r.decision)}>{t(`adm.sk.decision.${r.decision}`)}</Badge></Td>
                  <Td className="text-[12.5px]">{t(`adm.sk.stage.${r.fromStage}`)} → {t(`adm.sk.stage.${r.toStage}`)}</Td>
                </tr>
              ))}</tbody>
            </Table>
          )}
        </Card>
      </div>
    </div>
  );
}

export function decisionTone(d: string): "success" | "danger" | "warning" | "neutral" | "info" {
  return d === "approved" || d === "activated" || d === "passed" || d === "restored" ? "success"
    : d === "rejected" || d === "failed" ? "danger" : d === "rolled_back" || d === "deprecated" ? "warning" : d === "submitted" ? "info" : "neutral";
}

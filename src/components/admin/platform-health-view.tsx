"use client";

import Link from "next/link";
import { useState } from "react";
import { KeyRound, ListChecks, RefreshCw, Server, ServerCrash } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, PageHeader, Skeleton, Stat, Table, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { Availability, ConfigCard, DatabaseCard, Row, RuntimeCard, type DbHealth, type Runtime } from "@/components/analytics/system-health";
import { useMoney } from "./customers-view";

interface PlatformHealth {
  database: DbHealth;
  ai: { mode: "mock" | "live"; providers: Array<{ provider: string; label: string; configured: boolean; reachable: boolean | null; error: string | null; models: Array<{ tier: string; model: string; available: boolean | null }> }> };
  queue: { running: number; planned: number; waitingApproval: number; paused: number; stalled: number; stalledWorkspaces: number };
  activity24h: { completed: number; failed: number; aiCalls: number; aiFailures: number; costUsd: number };
  serverErrors24h: Array<{ route: string; status: number; n: number; workspaces: number }>;
  configuration: Record<string, boolean>;
  runtime: Runtime;
  encryption: { configured: boolean; currentKeyId: string | null; previousKeys: number; pendingReencryption: number; unknownKey: number } | null;
}

export function PlatformHealthView() {
  const { t } = useT();
  const money = useMoney();
  const { data, error, reload, setData, loading } = useApi<PlatformHealth>("/api/admin/platform-health");
  const [rechecking, setRechecking] = useState(false);
  const recheck = async () => {
    setRechecking(true);
    try { setData(await api<PlatformHealth>("/api/admin/platform-health?refresh=1")); } finally { setRechecking(false); }
  };

  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.health")} description={t("adm.health.desc")}
        actions={<Button variant="outline" loading={loading} icon={<RefreshCw className="size-4" />} onClick={reload}>{t("action.refresh")}</Button>} />
      {!data ? <div className="grid gap-4 lg:grid-cols-2">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-44" />)}</div> : (<>
        {data.ai.mode === "mock" && <Alert tone="warning">{t("analytics.health.mockDesc")}</Alert>}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5" data-testid="platform-activity">
          <Stat label={t("adm.health.completed")} value={data.activity24h.completed} tone="success" />
          <Stat label={t("adm.health.failed")} value={data.activity24h.failed} tone={data.activity24h.failed ? "danger" : "success"} />
          <Stat label={t("adm.health.aiCalls")} value={data.activity24h.aiCalls} />
          <Stat label={t("adm.health.aiFailures")} value={data.activity24h.aiFailures} tone={data.activity24h.aiFailures ? "warning" : "success"} />
          <Stat label={t("adm.health.cost")} value={money(data.activity24h.costUsd)} />
        </div>

        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-2">
          <Card className="lg:col-span-2" data-testid="platform-providers">
            <CardHeader title={<span className="inline-flex items-center gap-2"><Server className="size-4 text-fg-3" aria-hidden />{t("adm.health.providers")}</span>}
              actions={<Button size="sm" variant="outline" loading={rechecking} icon={<RefreshCw className="size-3.5" />} onClick={recheck}>{t("adm.health.recheck")}</Button>} />
            <Table>
              <thead><tr><Th>{t("adm.cust.provider")}</Th><Th>{t("adm.health.keyPresent")}</Th><Th>{t("adm.health.reachable")}</Th><Th>{t("analytics.col.model")}</Th></tr></thead>
              <tbody>{data.ai.providers.map((p) => (
                <tr key={p.provider}>
                  <Td className="font-medium text-fg">{p.label}</Td>
                  <Td>{p.configured ? <Badge tone="success" dot>{t("analytics.health.set")}</Badge> : <Badge tone="neutral" dot>{t("analytics.health.notSetShort")}</Badge>}</Td>
                  <Td className="text-[13px]"><Availability v={p.reachable} />{p.error && <bdi className="ms-2 text-[12px] text-danger">{p.error}</bdi>}</Td>
                  <Td className="text-[12.5px]">
                    {p.models.map((m) => <span key={m.tier} className="me-3 inline-flex items-center gap-1"><bdi className="font-mono">{m.model}</bdi><Availability v={m.available} /></span>)}
                  </Td>
                </tr>
              ))}</tbody>
            </Table>
          </Card>

          <Card>
            <CardHeader title={<span className="inline-flex items-center gap-2"><ListChecks className="size-4 text-fg-3" aria-hidden />{t("adm.health.queue")}</span>}
              actions={data.queue.stalled > 0 ? <Badge tone="warning">{t("analytics.health.stalledN", { n: data.queue.stalled })}</Badge> : undefined} />
            <dl className="px-5 pb-4" data-testid="platform-queue">
              <Row label={t("status.running")}><span className="tabular-nums">{data.queue.running}</span></Row>
              <Row label={t("status.planned")}><span className="tabular-nums">{data.queue.planned}</span></Row>
              <Row label={t("status.waiting_approval")}><span className="tabular-nums">{data.queue.waitingApproval}</span></Row>
              <Row label={t("status.paused")}><span className="tabular-nums">{data.queue.paused}</span></Row>
              <Row label={t("analytics.health.stalled")}><span className="tabular-nums">{data.queue.stalled}</span></Row>
              <Row label={t("adm.health.stalledWorkspaces")}><span className="tabular-nums">{data.queue.stalledWorkspaces}</span></Row>
            </dl>
            {data.queue.stalled > 0 && <div className="px-5 pb-4"><Alert tone="warning">{t("adm.health.stalledHint")}</Alert></div>}
          </Card>

          <DatabaseCard db={data.database} />

          <Card className="lg:col-span-2">
            <CardHeader title={<span className="inline-flex items-center gap-2"><ServerCrash className="size-4 text-fg-3" aria-hidden />{t("adm.health.errors")}</span>} />
            {data.serverErrors24h.length === 0 ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.health.noErrors")}</p> : (
              <Table>
                <thead><tr><Th>{t("adm.health.route")}</Th><Th>{t("adm.health.status")}</Th><Th>{t("adm.health.count")}</Th><Th>{t("adm.health.affected")}</Th></tr></thead>
                <tbody>{data.serverErrors24h.map((e) => (
                  <tr key={`${e.route}-${e.status}`}><Td><bdi className="font-mono text-[12.5px]">{e.route}</bdi></Td><Td>{e.status}</Td><Td className="tabular-nums">{e.n}</Td><Td className="tabular-nums">{e.workspaces}</Td></tr>
                ))}</tbody>
              </Table>
            )}
          </Card>

          <ConfigCard cfg={data.configuration} />
          <div className="space-y-6">
            <RuntimeCard rt={data.runtime} />
            {data.encryption && (
              <Card data-testid="platform-encryption">
                <CardHeader title={<span className="inline-flex items-center gap-2"><KeyRound className="size-4 text-fg-3" aria-hidden />{t("adm.health.encryption")}</span>}
                  actions={<Link href="/admin-panel/security" className="text-sm font-medium text-accent hover:underline">{t("adm.health.manageKeys")}</Link>} />
                <dl className="px-5 pb-4">
                  <Row label={t("adm.sec.current")}><bdi className="font-mono text-[12.5px]">{data.encryption.currentKeyId ?? "—"}</bdi></Row>
                  <Row label={t("adm.sec.previous")}>{data.encryption.previousKeys}</Row>
                  <Row label={t("adm.sec.pending")}><span className={data.encryption.pendingReencryption ? "text-warning" : ""}>{data.encryption.pendingReencryption}</span></Row>
                  <Row label={t("adm.sec.unknown")}><span className={data.encryption.unknownKey ? "text-danger" : ""}>{data.encryption.unknownKey}</span></Row>
                </dl>
              </Card>
            )}
          </div>
        </div>
      </>)}
    </div>
  );
}

"use client";

import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Card, CardHeader, ErrorState, PageHeader, Skeleton, Stat, StatusBadge, Table, Td, Th } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { useDate } from "./audit-table";
import { useMoney, type Usage } from "./customers-view";
import { AccountStatusCard, type AccountInfo } from "./account-status-card";
import { CustomerBillingCard } from "./billing/customer-billing-card";

interface Detail {
  kind: "organization" | "workspace"; id: string; name: string; createdAt: string; owner: { name: string; email: string } | null;
  workspaces: number; members: number; tasks: number; activeAgents: number; lastActivityAt: string | null; deletionScheduled: number;
  account: AccountInfo;
  usage30d?: Usage;
  workspaceList: Array<{
    id: string; name: string; createdAt: string; deletionScheduledFor: string | null; members: number; activeAgents: number;
    tasksByStatus: Record<string, number>; lastActivityAt: string | null; integrations: Array<{ provider: string; status: string }>; usage30d?: Usage;
  }>;
  memberList: Array<{ name: string; email: string; role: string; via: "organization" | "workspace"; workspace: string | null }>;
  usageByProvider30d?: Array<{ provider: string; costUsd: number; tokens: number; requests: number }>;
}

export function CustomerDetailView({ kind, id, canManageAccount = false }: { kind: string; id: string; canManageAccount?: boolean }) {
  const { t, locale } = useT();
  const fmt = useDate();
  const money = useMoney();
  const label = (key: string, fallback: string) => { const v = t(key); return v === key ? fallback : v; };
  const num = (n: number) => new Intl.NumberFormat(locale === "ar" ? "ar" : "en").format(n);
  const { data, error, reload } = useApi<Detail>(`/api/admin/customers/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`);
  const back = <Link href="/admin-panel/customers" className="inline-flex items-center gap-1.5 text-sm text-fg-3 hover:text-fg"><ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />{t("adm.cust.back")}</Link>;

  if (error) return <div className="space-y-4">{back}{(error as { status?: number }).status === 404 ? <Alert tone="warning">{t("adm.cust.notFound")}</Alert> : <ErrorState error={error} onRetry={reload} />}</div>;
  if (!data) return <div className="space-y-4">{back}<Skeleton className="h-40" /></div>;
  return (
    <div className="space-y-6">
      {back}
      <PageHeader title={<bdi>{data.name}</bdi>} description={<>
        <Badge tone={data.kind === "organization" ? "accent" : "neutral"}>{t(`adm.cust.kind.${data.kind}`)}</Badge>
        <span className="ms-2">{t("adm.cust.created")}: {fmt(data.createdAt)}</span>
        {data.owner && <span className="ms-2">· {t("adm.cust.owner")}: {data.owner.name} (<bdi>{data.owner.email}</bdi>)</span>}
      </>} />
      <p className="text-[12.5px] text-fg-3">{t("adm.cust.viewNote")}</p>
      <AccountStatusCard kind={data.kind} id={data.id} account={data.account} canManage={canManageAccount} onChanged={reload} />
      {canManageAccount && <CustomerBillingCard kind={data.kind} id={data.id} />}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="customer-stats">
        <Stat label={t("adm.cust.workspaces")} value={data.workspaces} />
        <Stat label={t("adm.cust.members")} value={data.members} />
        <Stat label={t("adm.cust.agents")} value={data.activeAgents} />
        <Stat label={t("adm.cust.tasks")} value={data.tasks} />
        {data.usage30d && <>
          <Stat label={t("adm.cust.cost30")} value={money(data.usage30d.costUsd)} tone="warning" />
          <Stat label={t("adm.cust.tokens30")} value={num(data.usage30d.tokens)} />
          <Stat label={t("adm.cust.requests30")} value={num(data.usage30d.requests)} />
        </>}
      </div>

      <Card>
        <CardHeader title={t("adm.cust.wsTitle")} />
        <Table>
          <thead><tr>
            <Th>{t("adm.cust.name")}</Th><Th>{t("adm.cust.members")}</Th><Th>{t("adm.cust.agents")}</Th><Th>{t("adm.cust.tasks")}</Th>
            <Th>{t("adm.cust.integrations")}</Th>{data.usage30d && <Th>{t("adm.cust.cost30")}</Th>}<Th>{t("adm.cust.lastActivity")}</Th>
          </tr></thead>
          <tbody>
            {data.workspaceList.map((w) => (
              <tr key={w.id} data-testid="customer-workspace">
                <Td><bdi className="font-medium text-fg">{w.name}</bdi>{w.deletionScheduledFor && <Badge tone="danger" className="ms-2">{t("adm.cust.deletion")}</Badge>}</Td>
                <Td className="tabular-nums">{w.members}</Td>
                <Td className="tabular-nums">{w.activeAgents}</Td>
                <Td>
                  <span className="flex flex-wrap gap-1">
                    {Object.entries(w.tasksByStatus).map(([s, n]) => <span key={s} className="inline-flex items-center gap-1"><StatusBadge status={s} /><span className="tabular-nums text-[12px]">{n}</span></span>)}
                    {!Object.keys(w.tasksByStatus).length && "—"}
                  </span>
                </Td>
                <Td className="text-[12.5px]">{w.integrations.length ? w.integrations.map((i) => `${i.provider} (${i.status})`).join(", ") : t("adm.cust.none")}</Td>
                {data.usage30d && <Td className="tabular-nums">{w.usage30d ? money(w.usage30d.costUsd) : "—"}</Td>}
                <Td className="whitespace-nowrap text-[12.5px]">{w.lastActivityAt ? fmt(w.lastActivityAt) : t("adm.cust.never")}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>

      {data.usageByProvider30d && data.usageByProvider30d.length > 0 && (
        <Card>
          <CardHeader title={t("adm.cust.byProvider")} />
          <Table>
            <thead><tr><Th>{t("adm.cust.provider")}</Th><Th>{t("adm.cust.cost30")}</Th><Th>{t("adm.cust.tokens30")}</Th><Th>{t("adm.cust.requests30")}</Th></tr></thead>
            <tbody>{data.usageByProvider30d.map((p) => (
              <tr key={p.provider}><Td>{p.provider}</Td><Td className="tabular-nums">{money(p.costUsd)}</Td><Td className="tabular-nums">{num(p.tokens)}</Td><Td className="tabular-nums">{num(p.requests)}</Td></tr>
            ))}</tbody>
          </Table>
        </Card>
      )}

      <Card>
        <CardHeader title={t("adm.cust.membersTitle")} />
        <Table>
          <thead><tr><Th>{t("adm.roles.person")}</Th><Th>{t("adm.cust.role")}</Th><Th>{t("adm.cust.via")}</Th></tr></thead>
          <tbody>{data.memberList.map((m, i) => (
            <tr key={`${m.email}-${m.via}-${m.workspace ?? ""}-${i}`}>
              <Td><span className="block text-fg">{m.name}</span><bdi className="text-[12.5px] text-fg-3">{m.email}</bdi></Td>
              <Td>{label(m.via === "organization" ? `org.role.${m.role}` : `settings.role.${m.role}`, m.role)}</Td>
              <Td className="text-[12.5px]">{t(`adm.cust.via.${m.via}`)}{m.workspace && <> · <bdi>{m.workspace}</bdi></>}</Td>
            </tr>
          ))}</tbody>
        </Table>
      </Card>
    </div>
  );
}

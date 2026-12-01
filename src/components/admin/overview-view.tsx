"use client";

import Link from "next/link";
import { Building2, KeyRound, Landmark, Users } from "lucide-react";
import { useT } from "@/components/providers";
import { Card, CardHeader, ErrorState, PageHeader, Skeleton, Stat } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { AuditTable, type AuditEntry } from "./audit-table";

interface Overview {
  counts: { users: number; workspaces: number; organizations: number; activeSessions: number };
  accounts: { trial: number; past_due: number; suspended: number; cancelled: number };
  audit: { recent: AuditEntry[] } | null;
}

export function OverviewView() {
  const { t } = useT();
  const { data, error, reload } = useApi<Overview>("/api/admin/overview");
  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.overview")} description={t("adm.ov.desc")} />
      {!data ? <Skeleton className="h-28" /> : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="admin-counts">
            <Stat label={t("adm.ov.users")} value={data.counts.users} icon={<Users className="size-4" />} />
            <Stat label={t("adm.ov.workspaces")} value={data.counts.workspaces} icon={<Building2 className="size-4" />} />
            <Stat label={t("adm.ov.organizations")} value={data.counts.organizations} icon={<Landmark className="size-4" />} />
            <Stat label={t("adm.ov.sessions")} value={data.counts.activeSessions} icon={<KeyRound className="size-4" />} />
          </div>
          <Card>
            <CardHeader title={t("adm.ov.subscriptions")} description={t("adm.ov.subscriptionsDesc")}
              actions={<Link href="/admin-panel/customers" className="text-sm font-medium text-accent hover:underline">{t("adm.nav.customers")}</Link>} />
            <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2 lg:grid-cols-4" data-testid="admin-subscriptions">
              <Stat label={t("adm.acct.status.trial")} value={data.accounts.trial} tone="info" />
              <Stat label={t("adm.acct.status.past_due")} value={data.accounts.past_due} tone={data.accounts.past_due ? "warning" : "success"} />
              <Stat label={t("adm.acct.status.suspended")} value={data.accounts.suspended} tone={data.accounts.suspended ? "danger" : "success"} />
              <Stat label={t("adm.acct.status.cancelled")} value={data.accounts.cancelled} tone="neutral" />
            </div>
          </Card>
        </>
      )}
      {data?.audit && (
        <Card>
          <CardHeader title={t("adm.ov.recent")} actions={<Link href="/admin-panel/audit" className="text-sm font-medium text-accent hover:underline">{t("adm.ov.viewAll")}</Link>} />
          <AuditTable entries={data.audit.recent} />
        </Card>
      )}
    </div>
  );
}

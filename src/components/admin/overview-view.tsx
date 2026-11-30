"use client";

import Link from "next/link";
import { Building2, KeyRound, Landmark, ShieldCheck, Users } from "lucide-react";
import { useApp } from "@/components/providers";
import { Card, CardHeader, ErrorState, PageHeader, Skeleton, Stat } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { AuditTable, IntegrityBanner, type AuditEntry, type Integrity } from "./audit-table";

interface Overview {
  me: { role: string; mfaVerified: boolean };
  counts: { users: number; workspaces: number; organizations: number; platformUsers: number; activeSessions: number };
  audit: { integrity: Integrity; recent: AuditEntry[] } | null;
}

export function OverviewView() {
  const { t } = useApp();
  const { data, error, reload } = useApi<Overview>("/api/admin/overview");
  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.overview")} description={t("adm.ov.desc")} />
      {!data ? <Skeleton className="h-28" /> : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5" data-testid="admin-counts">
          <Stat label={t("adm.ov.users")} value={data.counts.users} icon={<Users className="size-4" />} />
          <Stat label={t("adm.ov.workspaces")} value={data.counts.workspaces} icon={<Building2 className="size-4" />} />
          <Stat label={t("adm.ov.organizations")} value={data.counts.organizations} icon={<Landmark className="size-4" />} />
          <Stat label={t("adm.ov.platformUsers")} value={data.counts.platformUsers} icon={<ShieldCheck className="size-4" />} tone="warning" />
          <Stat label={t("adm.ov.sessions")} value={data.counts.activeSessions} icon={<KeyRound className="size-4" />} />
        </div>
      )}
      {data?.audit && (
        <Card>
          <CardHeader title={t("adm.ov.recent")} actions={<Link href="/admin/audit" className="text-sm font-medium text-accent hover:underline">{t("adm.ov.viewAll")}</Link>} />
          <div className="px-5 pb-3"><IntegrityBanner integrity={data.audit.integrity} /></div>
          <AuditTable entries={data.audit.recent} />
        </Card>
      )}
    </div>
  );
}

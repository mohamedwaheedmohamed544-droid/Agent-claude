"use client";

import { useState } from "react";
import { useT } from "@/components/providers";
import { ErrorState, PageHeader, Skeleton, Tabs } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { ApiCard, ModelsCard, ToolsCard, type UsageData } from "./usage-cards";

type Period = "7" | "30" | "90";

/** Platform-wide model usage, tool results and API requests (moved here from the customers' Analytics page). */
export function UsageView() {
  const { t } = useT();
  const [period, setPeriod] = useState<Period>("30");
  const { data, error, reload } = useApi<UsageData>(`/api/admin/usage?days=${period}`);
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.usage")} description={t("adm.usage.desc")}
        actions={<Tabs<Period> value={period} onChange={setPeriod} items={(["7", "30", "90"] as const).map((v) => ({ value: v, label: t("analytics.period.days", { n: Number(v) }) }))} />} />
      {error && <ErrorState error={error} onRetry={reload} />}
      {!data ? <Skeleton className="h-64" /> : (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 xl:grid-cols-2" data-testid="admin-usage">
          <div className="min-w-0 xl:col-span-2"><ModelsCard data={data} /></div>
          <div className="min-w-0"><ToolsCard data={data} /></div>
          <div className="min-w-0"><ApiCard data={data} /></div>
        </div>
      )}
    </div>
  );
}

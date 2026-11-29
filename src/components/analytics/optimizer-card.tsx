"use client";

import { Gauge } from "lucide-react";
import { Badge, Card, CardHeader, Table, Td, Th } from "@/components/ui";
import { useApp } from "@/components/providers";
import { useApi } from "@/lib/client/hooks";

interface Report {
  mode: "auto" | "observe" | "off"; days: number;
  totals: { tokensSaved: number; usdSaved: number };
  savings: Array<{ kind: string; events: number; tokens: number; usd: number }>;
  policy: Array<{ agent: string; name: string; configuredTier: string; currentTier: string; reason: string; evidence: Record<string, { runs: number; successRate: number | null }> }>;
}

/** Read-only view of what the self-optimizing runtime learned and saved. */
export function OptimizerCard() {
  const { t } = useApp();
  const { data } = useApi<Report>("/api/optimizer");
  if (!data) return null;
  const fmt = (n: number) => n.toLocaleString("en");
  return (
    <Card className="min-w-0 xl:col-span-2">
      <CardHeader title={<span className="inline-flex items-center gap-2"><Gauge className="size-4 text-fg-3" aria-hidden />{t("optimizer.title")}</span>}
        description={t("optimizer.desc", { days: data.days })}
        actions={<Badge tone={data.mode === "auto" ? "success" : "neutral"}>{t(`optimizer.mode.${data.mode}`)}</Badge>} />
      <div className="grid gap-3 px-5 pb-4 sm:grid-cols-2 lg:grid-cols-4">
        <div><p className="text-[12px] text-fg-3">{t("optimizer.tokensSaved")}</p><p className="text-xl font-semibold tabular-nums text-fg" dir="ltr">{fmt(data.totals.tokensSaved)}</p></div>
        <div><p className="text-[12px] text-fg-3">{t("optimizer.usdSaved")}</p><p className="text-xl font-semibold tabular-nums text-fg" dir="ltr">${data.totals.usdSaved.toFixed(2)}</p></div>
        {data.savings.slice(0, 2).map((s) => (
          <div key={s.kind}><p className="text-[12px] text-fg-3">{t(`optimizer.kind.${s.kind}`)}</p><p className="text-xl font-semibold tabular-nums text-fg" dir="ltr">{fmt(s.events)}</p></div>
        ))}
      </div>
      {data.policy.length > 0 && (
        <Table>
          <thead><tr><Th>{t("learning.col.agent")}</Th><Th>{t("optimizer.configured")}</Th><Th>{t("optimizer.current")}</Th><Th>{t("optimizer.why")}</Th></tr></thead>
          <tbody>
            {data.policy.map((p) => (
              <tr key={p.agent}>
                <Td className="font-medium text-fg">{p.name}</Td>
                <Td>{t(`agents.tier.${p.configuredTier}`)}</Td>
                <Td className={p.currentTier !== p.configuredTier ? "font-medium text-success" : ""}>{t(`agents.tier.${p.currentTier}`)}</Td>
                <Td className="text-[12.5px] text-fg-3">{t(`optimizer.reason.${p.reason}`)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <p className="px-5 py-3 text-[12px] text-fg-3">{t("optimizer.note")}</p>
    </Card>
  );
}

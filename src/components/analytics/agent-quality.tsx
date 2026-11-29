"use client";

import Link from "next/link";
import { Lightbulb, Star } from "lucide-react";
import { Card, CardHeader, EmptyState, Table, Td, Th, cx } from "@/components/ui";
import { useApp } from "@/components/providers";
import { useApi } from "@/lib/client/hooks";

interface Quality {
  days: number;
  agents: Array<{ agent: string; name: string | null; steps: number; completed: number; failed: number; successRate: number | null; ratings: number; positive: number; positiveRate: number | null; corrections: number; correctionRate: number | null; lessonsActive: number; lessonsPending: number }>;
  insights: Array<{ kind: "low_success" | "negative_feedback" | "pending_lessons" | "failing_tool"; subject: string; detail: Record<string, number | string> }>;
}
const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);

/** Agent quality (Product Master V1.1 §8.1, §16 Intelligence metrics) and detected patterns that need attention. */
export function AgentQualityCard() {
  const { t } = useApp();
  const { data } = useApi<Quality>("/api/learning/quality");
  if (!data) return null;
  return (
    <Card className="min-w-0 xl:col-span-2">
      <CardHeader title={<span className="inline-flex items-center gap-2"><Star className="size-4 text-fg-3" aria-hidden />{t("learning.quality.title")}</span>}
        description={t("learning.quality.desc", { days: data.days })} />
      {data.insights.length > 0 && (
        <ul className="mx-5 mb-4 space-y-1.5 rounded-xl bg-warning-soft px-4 py-3 text-[13px] text-fg">
          {data.insights.map((i) => (
            <li key={`${i.kind}:${i.subject}`} className="flex items-start gap-2">
              <Lightbulb className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
              <span>
                {t(`learning.insight.${i.kind}`, { subject: data.agents.find((a) => a.agent === i.subject)?.name ?? i.subject, ...i.detail })}
                {i.kind === "pending_lessons" && <> <Link href="/memory" className="font-medium underline underline-offset-2">{t("learning.reviewLessons")}</Link></>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {!data.agents.length ? <EmptyState title={t("learning.quality.empty")} /> : (
        <Table>
          <thead><tr>
            <Th>{t("learning.col.agent")}</Th><Th className="text-end">{t("learning.col.runs")}</Th><Th className="text-end">{t("learning.col.success")}</Th>
            <Th className="text-end">{t("learning.col.ratings")}</Th><Th className="text-end">{t("learning.col.positive")}</Th><Th className="text-end">{t("learning.col.corrections")}</Th>
            <Th className="text-end">{t("learning.col.lessons")}</Th>
          </tr></thead>
          <tbody>
            {data.agents.map((a) => (
              <tr key={a.agent}>
                <Td className="font-medium text-fg">{a.name ?? a.agent}</Td>
                <Td className="text-end tabular-nums">{a.completed + a.failed}</Td>
                <Td className={cx("text-end tabular-nums", a.successRate !== null && a.successRate < 0.7 && "text-danger")}>{pct(a.successRate)}</Td>
                <Td className="text-end tabular-nums">{a.ratings}</Td>
                <Td className={cx("text-end tabular-nums", a.positiveRate !== null && a.positiveRate < 0.5 && "text-warning")}>{pct(a.positiveRate)}</Td>
                <Td className="text-end tabular-nums">{a.corrections}</Td>
                <Td className="text-end tabular-nums">{a.lessonsActive}{a.lessonsPending ? <span className="text-warning"> (+{a.lessonsPending})</span> : null}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <p className="px-5 py-3 text-[12px] text-fg-3">{t("learning.quality.note")}</p>
    </Card>
  );
}

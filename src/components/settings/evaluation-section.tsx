"use client";

import { useState } from "react";
import { FlaskConical } from "lucide-react";
import { Alert, Button, Card, CardHeader, EmptyState, Table, Td, Th, cx } from "@/components/ui";
import { useApp } from "@/components/providers";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";

interface EvalSummary {
  dataset: string;
  cases: Array<{ key: string; category: string }>;
  models: Array<{ provider: string; model: string; cases: number; passRate: number; avgLatencyMs: number; costPerPassedCase: number | null; lastRun: string; categories: Record<string, { cases: number; passed: number }> }>;
}
const CATEGORIES = ["structured_output", "instruction_adherence", "tool_use", "task_completion"] as const;

/** Model evaluation (Blueprint §8.5): measured quality per approved provider, used by quality/balanced routing. */
export function EvaluationSection() {
  const { t, can } = useApp();
  const admin = can("admin");
  const { data, setData, error } = useApi<EvalSummary>(admin ? "/api/ai/evaluations" : null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  if (!admin) return null;

  const run = async () => {
    setRunning(true); setRunError(null);
    try { setData(await api<EvalSummary>("/api/ai/evaluations", { method: "POST", body: {} })); } catch (e) { setRunError((e as Error).message); } finally { setRunning(false); }
  };
  const pct = (v: number) => `${Math.round(v * 100)}%`;

  return (
    <Card>
      <CardHeader title={<span className="inline-flex items-center gap-2"><FlaskConical className="size-4 text-fg-3" aria-hidden />{t("settings.eval.title")}</span>}
        description={t("settings.eval.desc", { n: data?.cases.length ?? 6 })}
        actions={<Button size="sm" loading={running} onClick={run}>{t("settings.eval.run")}</Button>} />
      <div className="space-y-3 px-5 pb-3">
        <Alert tone="info">{t("settings.eval.note")}</Alert>
        {(runError || error) && <Alert tone="danger">{runError ?? error?.message}</Alert>}
      </div>
      {!data?.models.length ? <EmptyState icon={<FlaskConical className="size-5" />} title={t("settings.eval.empty")} /> : (
        <Table>
          <thead><tr>
            <Th>{t("analytics.col.provider")}</Th><Th>{t("analytics.col.model")}</Th><Th className="text-end">{t("settings.eval.pass")}</Th>
            {CATEGORIES.map((c) => <Th key={c} className="text-end">{t(`settings.eval.cat.${c}`)}</Th>)}
            <Th className="text-end">{t("analytics.col.latency")}</Th><Th className="text-end">{t("settings.eval.costPerPass")}</Th>
          </tr></thead>
          <tbody>
            {data.models.map((m) => (
              <tr key={`${m.provider}:${m.model}`}>
                <Td>{t(`analytics.provider.${m.provider}`)}</Td>
                <Td className="font-mono text-[12.5px]"><span dir="ltr">{m.model}</span></Td>
                <Td className={cx("text-end font-semibold tabular-nums", m.passRate >= 0.8 ? "text-success" : m.passRate < 0.5 ? "text-danger" : "text-warning")}>{pct(m.passRate)}</Td>
                {CATEGORIES.map((c) => { const v = m.categories[c]; return <Td key={c} className="text-end tabular-nums">{v ? `${v.passed}/${v.cases}` : "—"}</Td>; })}
                <Td className="text-end tabular-nums">{m.avgLatencyMs} ms</Td>
                <Td className="text-end tabular-nums"><span dir="ltr">{m.costPerPassedCase === null ? "—" : `$${m.costPerPassedCase.toFixed(4)}`}</span></Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

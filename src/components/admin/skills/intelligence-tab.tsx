"use client";

import Link from "next/link";
import { useState } from "react";
import { Brain, Wand2 } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, Select, Skeleton, Table, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { Mono, ReasonDialog, useUsd } from "./shared";

export interface Performance {
  key: string; runs: number; succeeded: number; successRate: number | null; quality: number | null; retries: number;
  avgCostUsd: number | null; recentAvgCostUsd: number | null; feedback: { n: number; positiveRate: number | null };
  judge: { n: number; avg: number | null }; offered: number; loaded: number; loadRate: number | null; avgLoadTokens?: number | null; stepSuccessWhenUsed: number | null; workspaces: number;
}
interface Rec { id: string; kind: string; skillKey: string | null; title: string; evidence: Record<string, unknown>; status: string; updatedAt: string }

const PERF_KINDS = ["improve", "reselect", "consolidate", "deprecate"];
const share = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);
const score = (x: number | null | undefined) => (x === null || x === undefined ? "—" : x.toFixed(2));

/** Skills Intelligence: quality, customer feedback, selection accuracy and cost per skill, and the recommendations they produce. */
export function IntelligenceTab() {
  const { t } = useT();
  const usd = useUsd();
  const [days, setDays] = useState(30);
  const perf = useApi<{ days: number; skills: Performance[] }>(`/api/admin/skills/performance?days=${days}`);
  const recs = useApi<{ recommendations: Rec[] }>("/api/admin/skills/recommendations?status=proposed");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger" | "info"; text: string } | null>(null);
  const [action, setAction] = useState<{ rec: Rec; action: "draft_improvement" | "accept" | "dismiss" } | null>(null);

  const analyze = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ ran: boolean; skills: number; recommendations: number }>("/api/admin/skills/recommendations", { body: { action: "analyze_performance" } });
      setMsg({ tone: "info", text: t("adm.sk.int.analyzed", { skills: r.skills, n: r.recommendations }) });
      await recs.reload();
    } catch (e) { setMsg({ tone: "danger", text: (e as Error).message }); } finally { setBusy(false); }
  };

  if (perf.error) return <ErrorState error={perf.error} onRetry={perf.reload} />;
  const list = (recs.data?.recommendations ?? []).filter((r) => PERF_KINDS.includes(r.kind));
  return (
    <div className="space-y-6" data-testid="skills-intelligence">
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      <Card>
        <CardHeader title={t("adm.sk.int.recs")} description={t("adm.sk.int.recsDesc")}
          actions={<Button variant="outline" icon={<Brain className="size-4" />} loading={busy} onClick={analyze} data-testid="analyze-performance">{t("adm.sk.int.analyze")}</Button>} />
        {!recs.data ? <div className="p-5"><Skeleton className="h-16" /></div> : !list.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.int.noRecs")}</p> : (
          <div className="overflow-x-auto px-5 pb-5">
            <Table><thead><tr><Th>{t("adm.sk.int.kind")}</Th><Th>{t("adm.sk.int.finding")}</Th><Th>{t("adm.sk.int.evidence")}</Th><Th>{""}</Th></tr></thead>
              <tbody>{list.map((r) => (
                <tr key={r.id} data-testid="perf-rec-row" data-kind={r.kind} data-key={r.skillKey ?? ""}>
                  <Td><Badge tone={r.kind === "improve" ? "warning" : r.kind === "deprecate" ? "danger" : "info"}>{t(`adm.sk.int.kind.${r.kind}`)}</Badge></Td>
                  <Td><span className="block text-fg">{r.title}</span>{r.skillKey && <Link className="text-[12px] text-accent underline" href={`/admin-panel/skills/${r.skillKey}`}><Mono>{r.skillKey}</Mono></Link>}</Td>
                  <Td className="text-[12px] text-fg-2"><Evidence e={r.evidence} /></Td>
                  <Td className="whitespace-nowrap text-end">
                    {(r.kind === "improve" || r.kind === "reselect") && <Button size="sm" icon={<Wand2 className="size-3.5" />} onClick={() => setAction({ rec: r, action: "draft_improvement" })} data-testid="draft-improvement">{t("adm.sk.int.draft")}</Button>}{" "}
                    <Button size="sm" variant="outline" onClick={() => setAction({ rec: r, action: "accept" })}>{t("adm.sk.int.accept")}</Button>{" "}
                    <Button size="sm" variant="ghost" onClick={() => setAction({ rec: r, action: "dismiss" })}>{t("adm.sk.int.dismiss")}</Button>
                  </Td>
                </tr>
              ))}</tbody></Table>
          </div>
        )}
      </Card>

      <Card>
        <CardHeader title={t("adm.sk.int.quality")} description={t("adm.sk.int.qualityDesc")}
          actions={<Select aria-label={t("adm.sk.int.window")} value={String(days)} onChange={(e) => setDays(Number(e.target.value))}>
            {[7, 30, 90, 365].map((d) => <option key={d} value={d}>{t("adm.sk.int.days", { n: d })}</option>)}
          </Select>} />
        {!perf.data ? <div className="p-5"><Skeleton className="h-32" /></div> : !perf.data.skills.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.int.noData")}</p> : (
          <div className="overflow-x-auto px-5 pb-5">
            <Table><thead><tr>
              <Th>{t("adm.sk.int.skill")}</Th><Th>{t("adm.sk.int.runs")}</Th><Th>{t("adm.sk.int.success")}</Th><Th>{t("adm.sk.int.qualityScore")}</Th>
              <Th>{t("adm.sk.int.feedback")}</Th><Th>{t("adm.sk.int.judge")}</Th><Th>{t("adm.sk.int.loadRate")}</Th><Th>{t("adm.sk.int.stepSuccess")}</Th><Th>{t("adm.sk.int.loadTokens")}</Th><Th>{t("adm.sk.int.cost")}</Th>
            </tr></thead>
              <tbody>{perf.data.skills.map((p) => (
                <tr key={p.key} data-testid="perf-row" data-key={p.key}>
                  <Td><Link className="text-accent underline" href={`/admin-panel/skills/${p.key}?section=quality`}><Mono>{p.key}</Mono></Link></Td>
                  <Td>{p.runs}</Td><Td>{p.successRate === null ? "—" : `${p.successRate}%`}</Td><Td>{score(p.quality)}</Td>
                  <Td>{p.feedback.n ? `${share(p.feedback.positiveRate)} (${p.feedback.n})` : "—"}</Td>
                  <Td>{p.judge.n ? `${score(p.judge.avg)} (${p.judge.n})` : "—"}</Td>
                  <Td>{p.offered ? `${share(p.loadRate)} (${p.loaded}/${p.offered})` : "—"}</Td>
                  <Td>{share(p.stepSuccessWhenUsed)}</Td>
                  <Td>{p.avgLoadTokens ?? "—"}</Td>
                  <Td>{p.avgCostUsd === null ? "—" : usd(p.avgCostUsd)}{p.recentAvgCostUsd && p.avgCostUsd && p.recentAvgCostUsd > p.avgCostUsd * 1.5 ? <Badge tone="warning">{t("adm.sk.int.rising")}</Badge> : null}</Td>
                </tr>
              ))}</tbody></Table>
            <p className="mt-3 text-[12px] text-fg-3">{t("adm.sk.int.privacy")}</p>
          </div>
        )}
      </Card>

      <ReasonDialog open={!!action} onClose={() => setAction(null)} tone={action?.action === "dismiss" ? "danger" : "primary"}
        title={action ? t(`adm.sk.int.title.${action.action}`) : ""} description={action ? `${action.rec.title}` : undefined}
        confirmLabel={action ? t(action.action === "draft_improvement" ? "adm.sk.int.draft" : action.action === "accept" ? "adm.sk.int.accept" : "adm.sk.int.dismiss") : ""}
        onConfirm={async (reason) => {
          const r = await api<{ version?: number; key?: string }>(`/api/admin/skills/recommendations/${action!.rec.id}`, { body: { action: action!.action, reason } });
          setMsg({ tone: "success", text: action!.action === "draft_improvement" ? t("adm.sk.int.drafted", { key: r.key ?? "", v: r.version ?? 0 }) : t("adm.sk.int.decided") });
          setAction(null); await recs.reload();
        }} />
    </div>
  );
}

function Evidence({ e }: { e: Record<string, unknown> }) {
  const { t } = useT();
  const parts: string[] = [];
  const n = (k: string) => (typeof e[k] === "number" ? (e[k] as number) : null);
  if (n("runs") !== null) parts.push(t("adm.sk.int.ev.runs", { n: n("runs")! }));
  if (n("successRate") !== null) parts.push(t("adm.sk.int.ev.success", { n: n("successRate")! }));
  if (n("offered") !== null) parts.push(t("adm.sk.int.ev.offered", { offered: n("offered")!, loaded: n("loaded") ?? 0 }));
  if (n("recentAvgCostUsd") !== null) parts.push(t("adm.sk.int.ev.cost"));
  if (e.feedback && typeof e.feedback === "object") parts.push(t("adm.sk.int.ev.feedback", { n: (e.feedback as { n: number }).n }));
  if (Array.isArray(e.skills)) parts.push((e.skills as string[]).join(" + "));
  if (n("unusedDays") !== null) parts.push(t("adm.sk.int.ev.unused", { n: n("unusedDays")! }));
  const fields = Array.isArray(e.issueFields) ? (e.issueFields as Array<{ field: string; n: number }>).slice(0, 3).map((f) => `${f.field} ×${f.n}`) : [];
  return <span>{parts.join(" · ")}{fields.length ? <><br /><Mono>{fields.join(", ")}</Mono></> : null}</span>;
}

/** One skill's quality evidence (skill page): performance, agent and model compatibility, failing fields, evaluation. */
export function SkillQualitySection({ skillKey, versions }: { skillKey: string; versions: number[] }) {
  const { t } = useT();
  const usd = useUsd();
  const { data, error, reload } = useApi<{ days: number; performance: Performance | null; byAgent: Array<{ agent: string; runs: number; successRate: number | null; quality: number | null }>;
    byModel: Array<{ model: string; runs: number; successRate: number | null; quality: number | null; avgCostUsd: number | null }>;
    failureKinds: Array<{ kind: string; n: number }>; issueFields: Array<{ field: string; n: number }> }>(`/api/admin/skills/${skillKey}/performance`);
  const [evalOpen, setEvalOpen] = useState(false);
  const [version, setVersion] = useState(versions[0] ?? 1);
  const [result, setResult] = useState<{ average: number | null; results: Array<{ test: string; score: number; notes: string }> } | null>(null);
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton className="h-48" />;
  const p = data.performance;
  return (
    <div className="space-y-4" data-testid="skill-quality">
      <Card>
        <CardHeader title={t("adm.sk.int.summary", { n: data.days })}
          actions={<Button variant="outline" onClick={() => setEvalOpen(true)} data-testid="evaluate-criteria">{t("adm.sk.int.evaluate")}</Button>} />
        <dl className="grid grid-cols-2 gap-3 px-5 pb-5 text-[13px] md:grid-cols-4">
          {[[t("adm.sk.int.runs"), p?.runs ?? 0], [t("adm.sk.int.success"), p?.successRate === null || !p ? "—" : `${p.successRate}%`], [t("adm.sk.int.qualityScore"), score(p?.quality)],
            [t("adm.sk.int.feedback"), p?.feedback.n ? `${share(p.feedback.positiveRate)} (${p.feedback.n})` : "—"], [t("adm.sk.int.judge"), p?.judge.n ? score(p.judge.avg) : "—"],
            [t("adm.sk.int.loadRate"), p?.offered ? `${share(p.loadRate)} (${p.loaded}/${p.offered})` : "—"], [t("adm.sk.int.stepSuccess"), share(p?.stepSuccessWhenUsed)],
            [t("adm.sk.int.cost"), p?.avgCostUsd == null ? "—" : usd(p.avgCostUsd)]].map(([k, v]) => (
            <div key={String(k)}><dt className="text-fg-3">{k}</dt><dd className="font-medium text-fg">{v}</dd></div>
          ))}
        </dl>
        {result && <div className="px-5 pb-5" data-testid="evaluation-result"><Alert tone="info">{t("adm.sk.int.evaluated", { score: score(result.average) })}</Alert>
          <ul className="mt-2 space-y-1 text-[12.5px]">{result.results.map((r) => <li key={r.test}><Mono>{r.test}</Mono>: {score(r.score)} — {r.notes}</li>)}</ul></div>}
      </Card>
      <div className="grid gap-4 md:grid-cols-2">
        <Card><CardHeader title={t("adm.sk.int.byAgent")} />
          <div className="overflow-x-auto px-5 pb-5">{!data.byAgent.length ? <p className="text-sm text-fg-3">{t("adm.sk.int.noData")}</p> : (
            <Table><thead><tr><Th>{t("adm.sk.int.agent")}</Th><Th>{t("adm.sk.int.runs")}</Th><Th>{t("adm.sk.int.success")}</Th><Th>{t("adm.sk.int.qualityScore")}</Th></tr></thead>
              <tbody>{data.byAgent.map((a) => <tr key={a.agent}><Td><Mono>{a.agent}</Mono></Td><Td>{a.runs}</Td><Td>{a.successRate === null ? "—" : `${a.successRate}%`}</Td><Td>{score(a.quality)}</Td></tr>)}</tbody></Table>)}</div></Card>
        <Card><CardHeader title={t("adm.sk.int.byModel")} />
          <div className="overflow-x-auto px-5 pb-5">{!data.byModel.length ? <p className="text-sm text-fg-3">{t("adm.sk.int.noData")}</p> : (
            <Table><thead><tr><Th>{t("adm.sk.int.model")}</Th><Th>{t("adm.sk.int.runs")}</Th><Th>{t("adm.sk.int.success")}</Th><Th>{t("adm.sk.int.cost")}</Th></tr></thead>
              <tbody>{data.byModel.map((m) => <tr key={m.model}><Td><Mono>{m.model}</Mono></Td><Td>{m.runs}</Td><Td>{m.successRate === null ? "—" : `${m.successRate}%`}</Td><Td>{m.avgCostUsd == null ? "—" : usd(m.avgCostUsd)}</Td></tr>)}</tbody></Table>)}</div></Card>
      </div>
      <Card><CardHeader title={t("adm.sk.int.failures")} description={t("adm.sk.int.failuresDesc")} />
        <div className="flex flex-wrap gap-2 px-5 pb-5">
          {!data.failureKinds.length && !data.issueFields.length ? <p className="text-sm text-fg-3">{t("adm.sk.int.noFailures")}</p> : <>
            {data.failureKinds.map((f) => <Badge key={f.kind} tone="danger">{f.kind} ×{f.n}</Badge>)}
            {data.issueFields.map((f) => <Badge key={f.field}><Mono>{f.field}</Mono> ×{f.n}</Badge>)}
          </>}
        </div></Card>
      <ReasonDialog open={evalOpen} onClose={() => setEvalOpen(false)} title={t("adm.sk.int.evaluate")} description={t("adm.sk.int.evaluateDesc")} confirmLabel={t("adm.sk.int.evaluate")}
        onConfirm={async (reason) => {
          setResult(await api(`/api/admin/skills/${skillKey}/evaluate`, { body: { version, reason } }));
          setEvalOpen(false); await reload();
        }}>
        <Select aria-label={t("adm.sk.int.version")} value={String(version)} onChange={(e) => setVersion(Number(e.target.value))}>
          {versions.map((v) => <option key={v} value={v}>v{v}</option>)}
        </Select>
      </ReasonDialog>
    </div>
  );
}

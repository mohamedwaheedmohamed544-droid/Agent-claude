"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { LayoutTemplate, Plus, Workflow } from "lucide-react";
import { api } from "@/lib/client/api";
import { useApi, timeAgo } from "@/lib/client/hooks";
import { useRecommendations } from "@/lib/client/use-recommendations";
import { rankTemplates } from "@/lib/recommendations";
import { useApp } from "@/components/providers";
import { Alert, Badge, Button, Card, EmptyState, ErrorState, LoadingBlock, PageHeader } from "@/components/ui";
import type { WorkflowRecord } from "@/lib/workflows/schema";

type Bi = { en: string; ar: string };
interface Template { key: string; name: Bi; description: Bi; steps: number }
const STATUS_TONE = { draft: "neutral", published: "success", archived: "neutral" } as const;

export function WorkflowsList() {
  const { t, locale, can } = useApp();
  const { templates: preferred } = useRecommendations();
  const router = useRouter();
  const { data, error, loading, reload } = useApi<{ workflows: WorkflowRecord[]; templates: Template[] }>("/api/workflows");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const admin = can("admin");

  const create = async (body: Record<string, unknown>, key: string) => {
    setBusy(key); setErr(null);
    try {
      const r = await api<{ workflow: WorkflowRecord }>("/api/workflows", { body });
      router.push(`/workflows/${r.workflow.id}`);
    } catch (e) { setErr((e as Error).message); setBusy(null); }
  };
  const blank = () => create({ name: locale === "ar" ? "مسار عمل جديد" : "New workflow" }, "blank");

  return (
    <div>
      <PageHeader icon={<Workflow className="size-5" />} title={t("wf.title")} description={t("wf.subtitle")}
        actions={admin && <Button icon={<Plus className="size-4" />} loading={busy === "blank"} onClick={blank}>{t("wf.new")}</Button>} />
      {err && <div className="mb-4"><Alert tone="danger">{err}</Alert></div>}
      {loading && !data ? <LoadingBlock rows={3} /> : error && !data ? <ErrorState error={error} onRetry={reload} /> : (
        <div className="space-y-8">
          {data!.workflows.length === 0 ? (
            <Card><EmptyState icon={<Workflow className="size-5" />} title={t("wf.empty")} description={t("wf.emptyBody")} /></Card>
          ) : (
            <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {data!.workflows.map((w) => (
                <li key={w.id} data-workflow-card={w.name}>
                  <Link href={`/workflows/${w.id}`} className="block h-full">
                    <Card className="h-full p-4 transition-colors hover:border-border-strong">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-[15px] font-semibold text-fg" dir="auto">{w.name}</p>
                        <Badge tone={STATUS_TONE[w.status]}>{t(`wf.status.${w.status}`)}</Badge>
                      </div>
                      {w.description && <p className="mt-1 line-clamp-2 text-[13px] text-fg-3" dir="auto">{w.description}</p>}
                      <p className="mt-3 flex flex-wrap gap-x-3 text-[12px] text-fg-3">
                        <span>{t("wf.steps", { n: w.definition.steps.length })}</span>
                        <span>{t("wf.version", { v: w.version })}</span>
                        <span>{t("wf.runs", { n: w.runs ?? 0 })}</span>
                        {w.lastRunAt && <span>{timeAgo(w.lastRunAt, t)}</span>}
                      </p>
                    </Card>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {admin && (
            <section>
              <h2 className="mb-3 flex items-center gap-2 text-[15px] font-semibold text-fg"><LayoutTemplate className="size-4" />{t("wf.templates")}</h2>
              <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                {rankTemplates(data!.templates, preferred).map((tp) => (
                  <li key={tp.key}>
                    <Card className="flex h-full flex-col p-4">
                      {preferred.includes(tp.key) && <span className="mb-1 text-xs font-medium text-accent-text">{locale === "ar" ? "مقترح لمساحتك" : "Suggested for your workspace"}</span>}
                      <p className="text-[14px] font-semibold text-fg">{tp.name[locale]}</p>
                      <p className="mt-1 flex-1 text-[12.5px] text-fg-3">{tp.description[locale]}</p>
                      <div className="mt-3 flex items-center justify-between">
                        <span className="text-[12px] text-fg-3">{t("wf.steps", { n: tp.steps })}</span>
                        <Button size="sm" variant="outline" loading={busy === tp.key} onClick={() => create({ templateKey: tp.key }, tp.key)}>{t("wf.useTemplate")}</Button>
                      </div>
                    </Card>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

"use client";

import Link from "next/link";
import { ArrowRight, Ban, CheckCircle2, CircleDot, Gavel, HelpCircle, MessageSquareReply, ShieldCheck, Workflow } from "lucide-react";
import { useApi } from "@/lib/client/hooks";
import { useApp } from "@/components/providers";
import { AgentName, Badge, Card, CardHeader, LoadingBlock, cx } from "@/components/ui";

interface Entry {
  at: string; type: string; actor: string | null; target: string | null; title: string; detail: string | null;
  classification: string | null; status: string | null; permission: { allowed: boolean; clearance: string; level: string; reason?: string } | null;
}
interface Trace { workflow: { id: string; name: string; version: number } | null; entries: Entry[] }

const ICON: Record<string, React.ReactNode> = {
  delegation: <ArrowRight className="size-3.5" />, handoff: <ArrowRight className="size-3.5" />, result: <CheckCircle2 className="size-3.5" />,
  blocked: <Ban className="size-3.5" />, question: <HelpCircle className="size-3.5" />, answer: <MessageSquareReply className="size-3.5" />,
  review: <ShieldCheck className="size-3.5" />, approval: <ShieldCheck className="size-3.5" />, decision: <Gavel className="size-3.5" />, step: <CircleDot className="size-3.5" />,
};
const LEVEL_TONE: Record<string, "neutral" | "info" | "warning" | "danger"> = { public: "neutral", internal: "info", confidential: "warning", restricted: "danger" };
const isAgent = (s: string | null) => Boolean(s && /^[a-z][a-z0-9_]*$/.test(s) && !["person", "review", "meeting"].includes(s));

/** Chronological collaboration trace: delegations, hand-offs, permission checks, questions, reviews, decisions. */
export function TraceTimeline({ taskId, live }: { taskId: string; live: boolean }) {
  const { t, locale } = useApp();
  const { data, loading } = useApi<Trace>(`/api/tasks/${taskId}/trace`, { intervalMs: live ? 4000 : 0 });
  const who = (s: string | null) => (!s ? null : isAgent(s) ? <AgentName slug={s} /> : <span dir="auto">{s === "person" ? t("trace.person") : s}</span>);
  return (
    <Card className="min-w-0" data-testid="task-trace">
      <CardHeader title={<span className="flex items-center gap-2"><Workflow className="size-4 text-fg-3" />{t("trace.title")}</span>}
        description={data?.workflow ? <Link href={`/workflows/${data.workflow.id}`} className="text-accent hover:underline">{t("trace.fromWorkflow", { name: data.workflow.name, v: data.workflow.version })}</Link> : t("trace.subtitle")} />
      <div className="px-5 pb-5">
        {loading && !data ? <LoadingBlock rows={3} /> : !data?.entries.length ? <p className="text-sm text-fg-3">{t("trace.empty")}</p> : (
          <ol className="relative space-y-3 border-s border-border ps-5">
            {data.entries.map((e, i) => (
              <li key={i} className="relative" data-trace={e.type}>
                <span className={cx("absolute -start-[27px] top-0.5 grid size-5 place-items-center rounded-full border bg-surface",
                  e.type === "blocked" || e.status === "failed" || e.status === "rejected" ? "border-danger text-danger" : e.type === "question" || e.type === "review" ? "border-warning text-warning" : "border-border text-fg-3")}>{ICON[e.type] ?? ICON.step}</span>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                  <span className="font-medium text-fg">{t(`trace.type.${e.type}`)}</span>
                  {who(e.actor)}{e.target && <><ArrowRight className="size-3 text-fg-3 rtl:rotate-180" />{who(e.target)}</>}
                  {e.classification && <Badge tone={LEVEL_TONE[e.classification] ?? "neutral"}>{t(`classification.${e.classification}`)}</Badge>}
                  {e.permission && <Badge tone={e.permission.allowed ? "success" : "danger"}>{e.permission.allowed ? t("trace.permitted", { clearance: t(`classification.${e.permission.clearance}`) }) : t("trace.blocked")}</Badge>}
                  <span className="ms-auto text-[11.5px] text-fg-3">{new Date(e.at).toLocaleTimeString(locale === "ar" ? "ar-SA" : "en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
                </div>
                <p className="mt-0.5 text-[13px] text-fg-2" dir="auto">{e.title}</p>
                {e.detail && <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-[12.5px] text-fg-3" dir="auto">{e.detail}</p>}
              </li>
            ))}
          </ol>
        )}
      </div>
    </Card>
  );
}

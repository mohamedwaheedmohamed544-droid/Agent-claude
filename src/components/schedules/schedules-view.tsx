"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CalendarClock, Play, Plus, Trash2 } from "lucide-react";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { useApp } from "@/components/providers";
import { Alert, Badge, Button, Card, Dialog, EmptyState, ErrorState, Field, Input, LoadingBlock, PageHeader, Select, Switch, Textarea } from "@/components/ui";

type Frequency = "daily" | "weekdays" | "weekly" | "monthly";
interface Schedule {
  id: string; title: string; prompt: string; frequency: Frequency; weekday: number | null; dayOfMonth: number | null; timeOfDay: string; timezone: string;
  enabled: boolean; nextRunAt: string; lastRunAt: string | null; lastTaskId: string | null; lastError: string | null; runCount: number; createdByName: string | null;
}
type Draft = { title: string; prompt: string; frequency: Frequency; weekday: number; dayOfMonth: number; timeOfDay: string; timezone: string; source: string | null };

const browserTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Riyadh"; } catch { return "Asia/Riyadh"; } };

function describe(s: Pick<Schedule, "frequency" | "weekday" | "dayOfMonth" | "timeOfDay">, t: (k: string, v?: Record<string, string | number>) => string) {
  const when = s.frequency === "weekly" ? `${t("sch.freq.weekly")} · ${t(`sch.day.${s.weekday}`)}` : s.frequency === "monthly" ? `${t("sch.freq.monthly")} · ${s.dayOfMonth}` : t(`sch.freq.${s.frequency}`);
  return `${when} · ${s.timeOfDay}`;
}

export function SchedulesView() {
  const { t, locale, session } = useApp();
  const params = useSearchParams();
  const { data, error, loading, reload } = useApi<{ schedules: Schedule[] }>("/api/schedules", { intervalMs: 30_000 });
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>({ title: "", prompt: "", frequency: "weekly", weekday: 0, dayOfMonth: 1, timeOfDay: "09:00", timezone: "Asia/Riyadh", source: null });
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const role = session.currentWorkspace?.role;
  const canWrite = role !== "viewer";

  // Prefill from a starter workflow ("Schedule weekly" on the onboarding result screen).
  useEffect(() => {
    const prompt = params.get("prompt");
    setDraft((d) => ({ ...d, timezone: browserTz(), ...(prompt ? { prompt, title: params.get("title") ?? "", source: params.get("source") } : {}) }));
    if (prompt) setOpen(true);
  }, [params]);

  const fmt = (iso: string) => new Date(iso).toLocaleString(locale === "ar" ? "ar-SA" : "en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  const save = async () => {
    setBusy(true); setFormError(null);
    try {
      await api("/api/schedules", { body: { ...draft, weekday: draft.frequency === "weekly" ? draft.weekday : null, dayOfMonth: draft.frequency === "monthly" ? draft.dayOfMonth : null } });
      setOpen(false); void reload();
    } catch (e) { setFormError((e as Error).message); } finally { setBusy(false); }
  };
  const act = async (fn: () => Promise<unknown>, msg?: string) => {
    setNotice(null);
    try { await fn(); if (msg) setNotice(msg); void reload(); } catch (e) { setNotice((e as Error).message); }
  };

  return (
    <div>
      <PageHeader icon={<CalendarClock className="size-5" />} title={t("sch.title")} description={t("sch.subtitle")}
        actions={canWrite && <Button icon={<Plus className="size-4" />} onClick={() => setOpen(true)}>{t("sch.new")}</Button>} />
      {notice && <div className="mb-4"><Alert tone="info">{notice}</Alert></div>}
      {loading && !data ? <LoadingBlock rows={3} /> : error && !data ? <ErrorState error={error} onRetry={reload} /> : !data!.schedules.length ? (
        <Card><EmptyState icon={<CalendarClock className="size-5" />} title={t("sch.empty")} description={t("sch.emptyBody")}
          action={canWrite && <Button icon={<Plus className="size-4" />} onClick={() => setOpen(true)}>{t("sch.new")}</Button>} /></Card>
      ) : (
        <ul className="space-y-3">
          {data!.schedules.map((s) => (
            <li key={s.id} data-schedule={s.title}>
              <Card className="p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-[15px] font-semibold text-fg" dir="auto">{s.title}{!s.enabled && <Badge tone="neutral">{t("sch.paused")}</Badge>}</p>
                    <p className="mt-0.5 text-[13px] text-fg-2">{describe(s, t)} <span className="text-fg-3">({s.timezone})</span></p>
                    <p className="mt-1 line-clamp-2 text-[12.5px] text-fg-3" dir="auto">{s.prompt}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    {canWrite && <Switch checked={s.enabled} onChange={(v) => act(() => api(`/api/schedules/${s.id}`, { method: "PATCH", body: { enabled: v } }))} label={s.title} />}
                    {canWrite && <Button size="sm" variant="outline" icon={<Play className="size-3.5" />} onClick={() => act(() => api(`/api/schedules/${s.id}/run`, { body: {} }), t("sch.started"))}>{t("sch.runNow")}</Button>}
                    {canWrite && <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label={`${t("sch.delete")} ${s.title}`} onClick={() => act(() => api(`/api/schedules/${s.id}`, { method: "DELETE" }))} />}
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 border-t border-border pt-3 text-[12.5px]">
                  <span><span className="text-fg-3">{t("sch.next")}: </span><span className="font-medium text-fg">{s.enabled ? fmt(s.nextRunAt) : "—"}</span></span>
                  <span><span className="text-fg-3">{t("sch.last")}: </span><span className="text-fg">{s.lastRunAt ? fmt(s.lastRunAt) : t("sch.never")}</span>
                    {s.lastTaskId && <Link href={`/tasks/${s.lastTaskId}`} className="ms-2 text-accent hover:underline">{t("sch.openTask")}</Link>}</span>
                  <span className="text-fg-3">{t("sch.runs", { n: s.runCount })}</span>
                </div>
                {s.lastError && <p className="mt-2 text-[12.5px] text-danger" dir="auto">{s.lastError}</p>}
              </Card>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-4 text-[12px] text-fg-3">{t("sch.note")}</p>

      <Dialog open={open} onClose={() => setOpen(false)} title={t("sch.new")} size="lg"
        footer={<><Button variant="ghost" onClick={() => setOpen(false)}>{t("sch.cancel")}</Button><Button onClick={save} loading={busy}>{t("sch.save")}</Button></>}>
        <div className="space-y-4">
          <Field label={t("sch.field.title")}><Input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} dir="auto" /></Field>
          <Field label={t("sch.field.prompt")}><Textarea rows={3} value={draft.prompt} onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} dir="auto" /></Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t("sch.field.frequency")}>
              <Select aria-label={t("sch.field.frequency")} value={draft.frequency} onChange={(e) => setDraft({ ...draft, frequency: e.target.value as Frequency })}>
                {(["daily", "weekdays", "weekly", "monthly"] as const).map((f) => <option key={f} value={f}>{t(`sch.freq.${f}`)}</option>)}
              </Select>
            </Field>
            {draft.frequency === "weekly" && (
              <Field label={t("sch.field.weekday")}>
                <Select aria-label={t("sch.field.weekday")} value={draft.weekday} onChange={(e) => setDraft({ ...draft, weekday: Number(e.target.value) })}>
                  {[0, 1, 2, 3, 4, 5, 6].map((d) => <option key={d} value={d}>{t(`sch.day.${d}`)}</option>)}
                </Select>
              </Field>
            )}
            {draft.frequency === "monthly" && (
              <Field label={t("sch.field.day")}>
                <Select aria-label={t("sch.field.day")} value={draft.dayOfMonth} onChange={(e) => setDraft({ ...draft, dayOfMonth: Number(e.target.value) })}>
                  {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}</option>)}
                </Select>
              </Field>
            )}
            <Field label={t("sch.field.time", { tz: draft.timezone })}><Input type="time" aria-label="Time" value={draft.timeOfDay} onChange={(e) => setDraft({ ...draft, timeOfDay: e.target.value })} dir="ltr" /></Field>
          </div>
          {formError && <Alert tone="danger">{formError}</Alert>}
        </div>
      </Dialog>
    </div>
  );
}

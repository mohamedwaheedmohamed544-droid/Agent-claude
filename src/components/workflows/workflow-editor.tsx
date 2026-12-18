"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Archive, CalendarClock, CheckCircle2, Plus, Play, Save, ShieldCheck, Trash2, Users, Bot, AlertTriangle } from "lucide-react";
import { api } from "@/lib/client/api";
import { useApi, timeAgo } from "@/lib/client/hooks";
import { useApp } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Dialog, ErrorState, Field, Input, LoadingBlock, Select, StatusBadge, Textarea, cx } from "@/components/ui";
import { TriggersCard } from "./triggers-card";
import { layers, type WorkflowDefinition, type WorkflowRecord, type WorkflowStep } from "@/lib/workflows/schema";

interface AgentLite { slug: string; nameAr: string; nameEn: string; roleTitle: string; isOrchestrator: boolean; relationships: { canJoinMeetings: boolean } }
interface Run { id: string; title: string; status: string; version: number; createdAt: string; createdByName: string | null }
interface Issue { path: string; message: string }

const KIND_ICON = { agent: <Bot className="size-3.5" />, meeting: <Users className="size-3.5" />, review: <ShieldCheck className="size-3.5" /> };
const KIND_TONE = { agent: "border-border", meeting: "border-info/50", review: "border-warning/60" };

function nextKey(steps: WorkflowStep[], prefix: string) {
  for (let i = steps.length + 1; ; i++) if (!steps.some((s) => s.key === `${prefix}_${i}`)) return `${prefix}_${i}`;
}

export function WorkflowEditor({ id }: { id: string }) {
  const { t, locale, can } = useApp();
  const admin = can("admin");
  const { data, error, loading, reload } = useApi<{ workflow: WorkflowRecord; runs: Run[] }>(`/api/workflows/${id}`);
  const agentsApi = useApi<{ agents: AgentLite[] }>("/api/agents?lifecycle=active");
  const agents = (agentsApi.data?.agents ?? []).filter((a) => !a.isOrchestrator);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [def, setDef] = useState<WorkflowDefinition | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [notice, setNotice] = useState<{ tone: "success" | "danger" | "info"; text: string; taskId?: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [schedOpen, setSchedOpen] = useState(false);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const loadedVersion = useRef<string | null>(null);

  useEffect(() => {
    if (!data) return;
    const tag = `${data.workflow.id}:${data.workflow.version}:${data.workflow.updatedAt}`;
    if (loadedVersion.current === tag) return;
    loadedVersion.current = tag;
    setName(data.workflow.name); setDescription(data.workflow.description); setDef(structuredClone(data.workflow.definition));
  }, [data]);

  // Live validation against the current workforce.
  useEffect(() => {
    if (!def || !admin) return;
    const h = setTimeout(() => {
      api<{ issues: Issue[] }>("/api/workflows/validate", { body: { definition: def } }).then((r) => setIssues(r.issues)).catch(() => {});
    }, 400);
    return () => clearTimeout(h);
  }, [def, admin]);

  const cols = useMemo(() => (def ? layers(def.steps) : []), [def]);
  if (loading && !data) return <LoadingBlock rows={5} />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  if (!data || !def) return <LoadingBlock rows={5} />;
  const wf = data.workflow;
  const editable = admin && wf.status !== "archived";
  const agentName = (slug: string | null | undefined) => { const a = agents.find((x) => x.slug === slug); return a ? (locale === "ar" ? a.nameAr : `${a.nameAr} · ${a.nameEn}`) : slug ?? "—"; };
  const setStep = (key: string, patch: Partial<WorkflowStep>) => setDef({ ...def, steps: def.steps.map((s) => (s.key === key ? { ...s, ...patch } : s)) });
  const addStep = (kind: WorkflowStep["kind"]) => {
    const last = def.steps[def.steps.length - 1];
    const key = nextKey(def.steps, kind === "review" ? "review" : kind === "meeting" ? "meeting" : "step");
    const step: WorkflowStep = { key, kind, agent: kind === "agent" ? agents[0]?.slug ?? null : null, participants: kind === "meeting" ? agents.slice(0, 2).map((a) => a.slug) : [],
      title: t(`wf.kind.${kind}`), instruction: "", expected_output: "", depends_on: last ? [last.key] : [], condition: null, max_attempts: kind === "review" ? 1 : 3 };
    setDef({ ...def, steps: [...def.steps, step] });
  };
  const removeStep = (key: string) => setDef({ ...def, steps: def.steps.filter((s) => s.key !== key).map((s) => ({ ...s, depends_on: s.depends_on.filter((d) => d !== key) })) });
  const stepIssues = (i: number) => issues.filter((x) => x.path.startsWith(`steps.${i}.`) || x.path === `steps.${i}`);

  const act = async (label: string, fn: () => Promise<unknown>, ok?: (r: unknown) => void) => {
    setBusy(label); setNotice(null);
    try { const r = await fn(); ok?.(r); await reload(); } catch (e) { setNotice({ tone: "danger", text: (e as Error).message }); } finally { setBusy(null); }
  };
  const save = () => act("save", () => api<{ workflow: WorkflowRecord }>(`/api/workflows/${id}`, { method: "PATCH", body: { name, description, definition: def } }),
    (r) => { const w = (r as { workflow: WorkflowRecord }).workflow; setNotice({ tone: "success", text: w.version === wf.version ? t("wf.noChanges") : t("wf.saved", { v: w.version }) }); });
  const setStatus = (status: string) => act(status, () => api(`/api/workflows/${id}/status`, { body: { status } }));
  const run = () => act("run", () => api<{ taskId: string }>(`/api/workflows/${id}/run`, { body: { inputs } }),
    (r) => { setRunOpen(false); setNotice({ tone: "success", text: t("wf.started"), taskId: (r as { taskId: string }).taskId }); });
  const dirty = name !== wf.name || description !== wf.description || JSON.stringify(def) !== JSON.stringify(wf.definition);

  return (
    <div className="space-y-5">
      <Link href="/workflows" className="inline-flex items-center gap-1 text-[13px] text-fg-3 hover:text-fg"><ArrowLeft className="size-3.5 rtl:rotate-180" />{t("wf.back")}</Link>

      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={wf.status === "published" ? "success" : "neutral"}>{t(`wf.status.${wf.status}`)}</Badge>
              <span className="text-[12px] text-fg-3">{t("wf.version", { v: wf.version })}</span>
            </div>
            {editable ? (
              <div className="grid gap-3 md:grid-cols-[1fr_2fr]">
                <Field label={t("wf.name")}><Input value={name} onChange={(e) => setName(e.target.value)} dir="auto" /></Field>
                <Field label={t("wf.description")}><Input value={description} onChange={(e) => setDescription(e.target.value)} dir="auto" /></Field>
              </div>
            ) : (<><h1 className="text-[20px] font-semibold text-fg" dir="auto">{wf.name}</h1><p className="text-[13px] text-fg-3" dir="auto">{wf.description}</p></>)}
          </div>
          <div className="flex flex-wrap gap-2">
            {editable && <Button variant="outline" icon={<Save className="size-4" />} loading={busy === "save"} disabled={!dirty || issues.length > 0} onClick={save}>{t("wf.save")}</Button>}
            {admin && wf.status === "draft" && <Button variant="secondary" icon={<CheckCircle2 className="size-4" />} loading={busy === "published"} disabled={dirty || issues.length > 0} onClick={() => setStatus("published")}>{t("wf.publish")}</Button>}
            {admin && wf.status === "published" && <Button variant="ghost" loading={busy === "draft"} onClick={() => setStatus("draft")}>{t("wf.unpublish")}</Button>}
            {(wf.status === "published" || (admin && wf.status === "draft")) && can("member") && (
              <Button icon={<Play className="size-4" />} disabled={dirty} onClick={() => { setInputs({}); setRunOpen(true); }}>{wf.status === "draft" ? t("wf.testRun") : t("wf.run")}</Button>
            )}
            {wf.status === "published" && can("member") && <Button variant="outline" icon={<CalendarClock className="size-4" />} onClick={() => setSchedOpen(true)}>{t("wf.schedule")}</Button>}
            {admin && wf.status !== "archived" && <Button variant="ghost" icon={<Archive className="size-4" />} loading={busy === "archived"} onClick={() => setStatus("archived")}>{t("wf.archive")}</Button>}
            {admin && wf.status === "archived" && <Button variant="outline" loading={busy === "draft"} onClick={() => setStatus("draft")}>{t("wf.restore")}</Button>}
          </div>
        </div>
        {!admin && <div className="mt-3"><Alert tone="info">{t("wf.readOnly")}</Alert></div>}
        {notice && <div className="mt-3"><Alert tone={notice.tone} action={notice.taskId && <Link href={`/tasks/${notice.taskId}`}><Button size="sm" variant="outline">{t("wf.openRun")}</Button></Link>}>{notice.text}</Alert></div>}
        {editable && (
          <div className="mt-3" data-testid="wf-validation">
            {issues.length === 0 ? <p className="flex items-center gap-1.5 text-[12.5px] text-success"><CheckCircle2 className="size-3.5" />{t("wf.valid")}</p> : (
              <Alert tone="warning" title={t("wf.issues")}><ul className="list-disc ps-4">{issues.map((x, i) => <li key={i}><code className="font-mono text-[11.5px]">{x.path}</code> — {x.message}</li>)}</ul></Alert>
            )}
          </div>
        )}
      </Card>

      {/* Flow preview: one column per dependency layer. */}
      <Card>
        <CardHeader title={t("wf.flow")} description={t("wf.flowHint")} />
        <div className="flex gap-3 overflow-x-auto px-5 pb-5" data-testid="wf-flow">
          {cols.map((col, ci) => (
            <div key={ci} className="flex min-w-[200px] flex-col gap-2">
              <span className="text-[11px] font-medium uppercase tracking-wide text-fg-3">{ci + 1}</span>
              {col.map((k) => {
                const s = def.steps.find((x) => x.key === k)!;
                return (
                  <a key={k} href={`#step-${k}`} className={cx("rounded-xl border-2 bg-surface px-3 py-2 text-[12.5px] hover:bg-surface-2", KIND_TONE[s.kind])}>
                    <span className="flex items-center gap-1.5 text-fg-3">{KIND_ICON[s.kind]}{t(`wf.kind.${s.kind}`)}</span>
                    <span className="mt-0.5 block font-medium text-fg" dir="auto">{s.title}</span>
                    <span className="block truncate text-fg-3" dir="auto">{s.kind === "agent" ? agentName(s.agent) : s.kind === "meeting" ? s.participants.map(agentName).join("، ") : t("trace.person")}</span>
                  </a>
                );
              })}
            </div>
          ))}
        </div>
      </Card>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <section className="space-y-3">
          <h2 className="text-[15px] font-semibold text-fg">{t("wf.stepsTitle")}</h2>
          {def.steps.map((s, i) => (
            <Card key={s.key} id={`step-${s.key}`} className={cx("border-2 p-4", KIND_TONE[s.kind])} data-step={s.key}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-2 text-[13px] font-medium text-fg-2">{KIND_ICON[s.kind]}{t(`wf.kind.${s.kind}`)} <code className="font-mono text-[11.5px] text-fg-3">{s.key}</code></p>
                {editable && def.steps.length > 1 && <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label={`${t("wf.step.remove")} ${s.key}`} onClick={() => removeStep(s.key)} />}
              </div>
              <fieldset disabled={!editable} className="mt-3 grid gap-3 md:grid-cols-2">
                <Field label={t("wf.step.title")}><Input value={s.title} onChange={(e) => setStep(s.key, { title: e.target.value })} dir="auto" /></Field>
                {editable && wf.status === "draft" && wf.templateKey === "tender_response" &&
                  s.key === "qa" && s.kind === "agent" && !s.agent && s.depends_on.length > 0 && (
                    <div className="rounded-lg border border-border p-3 md:col-span-2">
                      <p className="mb-2 text-sm text-fg-2">{t("wf.qa.missing")}</p>
                      <Button type="button" size="sm" variant="outline" onClick={() => setStep(s.key, {
                        kind: "review", agent: null, participants: [], max_attempts: 1,
                        instruction: t("wf.qa.review"), expected_output: "",
                      })}>{t("wf.qa.convert")}</Button>
                    </div>
                  )}
                {s.kind === "agent" && (
                  <Field label={t("wf.step.agent")}>
                    <Select aria-label={`${t("wf.step.agent")} ${s.key}`} value={s.agent ?? ""} onChange={(e) => setStep(s.key, { agent: e.target.value || null })}>
                      <option value="">{t("wf.chooseAgent")}</option>
                      {agents.map((a) => <option key={a.slug} value={a.slug}>{a.nameAr} · {a.roleTitle || a.nameEn}</option>)}
                    </Select>
                  </Field>
                )}
                {s.kind === "meeting" && (
                  <Field label={t("wf.step.participants")}>
                    <div className="flex flex-wrap gap-1.5">
                      {agents.filter((a) => a.relationships.canJoinMeetings).map((a) => {
                        const on = s.participants.includes(a.slug);
                        return <button key={a.slug} type="button" aria-pressed={on} onClick={() => setStep(s.key, { participants: on ? s.participants.filter((x) => x !== a.slug) : [...s.participants, a.slug] })}
                          className={cx("rounded-full border px-2.5 py-1 text-[12px]", on ? "border-accent bg-accent-soft text-accent" : "border-border text-fg-2")}>{a.nameAr}</button>;
                      })}
                    </div>
                  </Field>
                )}
                <div className="md:col-span-2">
                  <Field label={s.kind === "review" ? t("wf.step.reviewInstruction") : t("wf.step.instruction")}>
                    <Textarea rows={3} value={s.instruction} onChange={(e) => setStep(s.key, { instruction: e.target.value })} dir="auto" />
                  </Field>
                </div>
                {s.kind !== "review" && <Field label={t("wf.step.expected")}><Input value={s.expected_output} onChange={(e) => setStep(s.key, { expected_output: e.target.value })} dir="auto" /></Field>}
                <Field label={t("wf.step.dependsOn")}>
                  <div className="flex flex-wrap gap-1.5">
                    {def.steps.filter((x) => x.key !== s.key).map((x) => {
                      const on = s.depends_on.includes(x.key);
                      return <button key={x.key} type="button" aria-pressed={on} onClick={() => setStep(s.key, { depends_on: on ? s.depends_on.filter((d) => d !== x.key) : [...s.depends_on, x.key] })}
                        className={cx("rounded-full border px-2.5 py-1 text-[12px]", on ? "border-accent bg-accent-soft text-accent" : "border-border text-fg-2")} dir="auto">{x.title}</button>;
                    })}
                    {!s.depends_on.length && <span className="text-[12px] text-fg-3">{t("wf.step.none")}</span>}
                  </div>
                </Field>
                {s.kind !== "review" && (<>
                  <Field label={t("wf.step.condition")} hint={t("wf.step.conditionHint")}><Input value={s.condition ?? ""} onChange={(e) => setStep(s.key, { condition: e.target.value || null })} dir="auto" /></Field>
                  <Field label={t("wf.step.attempts")}>
                    <Select value={s.max_attempts} onChange={(e) => setStep(s.key, { max_attempts: Number(e.target.value) })}>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}</Select>
                  </Field>
                </>)}
              </fieldset>
              {stepIssues(i).length > 0 && <p className="mt-2 flex items-start gap-1.5 text-[12.5px] text-warning"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" />{stepIssues(i).map((x) => x.message).join(" · ")}</p>}
            </Card>
          ))}
          {editable && (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" icon={<Plus className="size-4" />} onClick={() => addStep("agent")}>{t("wf.addAgent")}</Button>
              <Button variant="outline" icon={<Users className="size-4" />} onClick={() => addStep("meeting")}>{t("wf.addMeeting")}</Button>
              <Button variant="outline" icon={<ShieldCheck className="size-4" />} onClick={() => addStep("review")}>{t("wf.addReview")}</Button>
            </div>
          )}
        </section>

        <aside className="space-y-5">
          {admin && <TriggersCard workflowId={wf.id} published={wf.status === "published"} inputs={wf.definition.inputs} />}
          <Card>
            <CardHeader title={t("wf.inputs")} description={t("wf.inputsHint")} />
            <div className="space-y-2 px-5 pb-5">
              {def.inputs.map((inp, i) => (
                <fieldset key={i} disabled={!editable} className="grid grid-cols-[1fr_1.4fr_auto] items-end gap-2">
                  <Field label={t("wf.inputKey")}><Input value={inp.key} dir="ltr" onChange={(e) => setDef({ ...def, inputs: def.inputs.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)) })} /></Field>
                  <Field label={t("wf.inputLabel")}><Input value={inp.label} dir="auto" onChange={(e) => setDef({ ...def, inputs: def.inputs.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} /></Field>
                  {editable && <Button variant="ghost" size="icon" aria-label="Remove input" onClick={() => setDef({ ...def, inputs: def.inputs.filter((_, j) => j !== i) })}><Trash2 className="size-3.5" /></Button>}
                </fieldset>
              ))}
              {editable && <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setDef({ ...def, inputs: [...def.inputs, { key: `input_${def.inputs.length + 1}`, label: "", required: true }] })}>{t("wf.addInput")}</Button>}
            </div>
          </Card>
          <Card>
            <CardHeader title={t("wf.runsTitle")} />
            <ul className="divide-y divide-border px-5 pb-3 text-[13px]">
              {!data.runs.length && <li className="py-2 text-fg-3">{t("wf.noRuns")}</li>}
              {data.runs.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-2 py-2" data-run={r.id}>
                  <Link href={`/tasks/${r.id}`} className="min-w-0"><span className="block truncate text-fg hover:text-accent" dir="auto">{r.title}</span>
                    <span className="text-[11.5px] text-fg-3">v{r.version} · {r.createdByName ?? ""} · {timeAgo(r.createdAt, t)}</span></Link>
                  <StatusBadge status={r.status} />
                </li>
              ))}
            </ul>
          </Card>
        </aside>
      </div>

      <Dialog open={runOpen} onClose={() => setRunOpen(false)} title={t("wf.runTitle", { name: wf.name })}
        footer={<><Button variant="ghost" onClick={() => setRunOpen(false)}>{t("sch.cancel")}</Button><Button icon={<Play className="size-4" />} loading={busy === "run"} onClick={run}>{t("wf.start")}</Button></>}>
        <div className="space-y-3">
          {wf.definition.inputs.length === 0 && <p className="text-[13px] text-fg-3">{wf.description}</p>}
          {wf.definition.inputs.map((inp) => (
            <Field key={inp.key} label={`${inp.label}${inp.required ? " *" : ""}`}><Input value={inputs[inp.key] ?? ""} onChange={(e) => setInputs({ ...inputs, [inp.key]: e.target.value })} dir="auto" /></Field>
          ))}
        </div>
      </Dialog>
      <ScheduleDialog open={schedOpen} onClose={() => setSchedOpen(false)} wf={wf} onSaved={() => { setSchedOpen(false); setNotice({ tone: "success", text: t("wf.scheduleSaved") }); }} />
    </div>
  );
}

function ScheduleDialog({ open, onClose, wf, onSaved }: { open: boolean; onClose: () => void; wf: WorkflowRecord; onSaved: () => void }) {
  const { t } = useApp();
  const [frequency, setFrequency] = useState<"daily" | "weekdays" | "weekly" | "monthly">("weekly");
  const [weekday, setWeekday] = useState(0);
  const [day, setDay] = useState(1);
  const [time, setTime] = useState("09:00");
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Riyadh"; } catch { return "Asia/Riyadh"; } })();
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      await api("/api/schedules", { body: { title: wf.name, frequency, weekday: frequency === "weekly" ? weekday : null, dayOfMonth: frequency === "monthly" ? day : null, timeOfDay: time, timezone: tz, workflowId: wf.id, workflowInputs: inputs, source: "workflow" } });
      onSaved();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onClose={onClose} title={t("wf.scheduleTitle", { name: wf.name })}
      footer={<><Button variant="ghost" onClick={onClose}>{t("sch.cancel")}</Button><Button loading={busy} onClick={save}>{t("sch.save")}</Button></>}>
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={t("sch.field.frequency")}>
            <Select value={frequency} onChange={(e) => setFrequency(e.target.value as typeof frequency)}>{(["daily", "weekdays", "weekly", "monthly"] as const).map((f) => <option key={f} value={f}>{t(`sch.freq.${f}`)}</option>)}</Select>
          </Field>
          {frequency === "weekly" && <Field label={t("sch.field.weekday")}><Select value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>{[0, 1, 2, 3, 4, 5, 6].map((d) => <option key={d} value={d}>{t(`sch.day.${d}`)}</option>)}</Select></Field>}
          {frequency === "monthly" && <Field label={t("sch.field.day")}><Select value={day} onChange={(e) => setDay(Number(e.target.value))}>{Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}</option>)}</Select></Field>}
          <Field label={t("sch.field.time", { tz })}><Input type="time" value={time} onChange={(e) => setTime(e.target.value)} dir="ltr" /></Field>
        </div>
        {wf.definition.inputs.map((inp) => <Field key={inp.key} label={`${inp.label}${inp.required ? " *" : ""}`}><Input value={inputs[inp.key] ?? ""} onChange={(e) => setInputs({ ...inputs, [inp.key]: e.target.value })} dir="auto" /></Field>)}
        {err && <Alert tone="danger">{err}</Alert>}
      </div>
    </Dialog>
  );
}

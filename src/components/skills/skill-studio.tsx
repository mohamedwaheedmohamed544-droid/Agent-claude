"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, CheckCircle2, FlaskConical, Plus, Rocket, Save, Trash2, XCircle } from "lucide-react";
import { api } from "@/lib/client/api";
import { useApi, timeAgo } from "@/lib/client/hooks";
import { useApp } from "@/components/providers";
import { Alert, AgentName, Badge, Button, Card, CardHeader, ErrorState, Field, Input, LoadingBlock, Select, Stat, StatusBadge, Switch, Textarea, cx } from "@/components/ui";
import { FIELD_TYPES, sampleFor, type Field as SkillField, type SkillDefinition, type SkillMetrics, type SkillVersionRecord } from "@/lib/skills/schema";

interface Detail {
  skill: { key: string; name: string; builtin: boolean; executable: boolean; publishedVersion: number | null };
  versions: SkillVersionRecord[];
  metrics: SkillMetrics;
  recentRuns: Array<{ id: string; version: number; agent: string | null; taskId: string | null; isTest: boolean; testName: string | null; status: string; issues: Array<{ field: string; message: string }>; durationMs: number | null; createdAt: string }>;
}
interface TestResult { name: string; status: string; issues: Array<{ field: string; message: string }>; output: Record<string, unknown> | null }

const blankDefinition = (): SkillDefinition => ({
  inputs: [{ key: "text", label: "Text", description: "", type: "string", required: true }],
  outputs: [{ key: "result", label: "Result", description: "", type: "string", required: true }],
  procedure: "", requiredTools: [], requiredClearance: "internal", tests: [],
});
const RUN_TONE: Record<string, "success" | "warning" | "danger" | "neutral"> = { succeeded: "success", invalid: "warning", failed: "danger", blocked: "neutral" };

function FieldsEditor({ fields, onChange, disabled, label }: { fields: SkillField[]; onChange: (f: SkillField[]) => void; disabled: boolean; label: string }) {
  const { t } = useApp();
  const set = (i: number, patch: Partial<SkillField>) => onChange(fields.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  return (
    <div className="space-y-2" data-fields={label}>
      {fields.map((f, i) => (
        <fieldset key={i} disabled={disabled} className="rounded-xl border border-border p-3">
          <div className="grid gap-2 sm:grid-cols-[1fr_1.3fr_1fr_auto_auto] sm:items-end">
            <Field label={t("skill.field.key")}><Input aria-label={`${label} ${i + 1} key`} value={f.key} dir="ltr" onChange={(e) => set(i, { key: e.target.value })} /></Field>
            <Field label={t("skill.field.label")}><Input aria-label={`${label} ${i + 1} label`} value={f.label} dir="auto" onChange={(e) => set(i, { label: e.target.value })} /></Field>
            <Field label={t("skill.field.type")}>
              <Select aria-label={`${label} ${i + 1} type`} value={f.type} onChange={(e) => set(i, { type: e.target.value as SkillField["type"], itemFields: e.target.value === "object_list" ? f.itemFields ?? [{ key: "name", label: "Name", type: "string", required: true }] : undefined })}>
                {FIELD_TYPES.map((x) => <option key={x} value={x}>{t(`skill.type.${x}`)}</option>)}
              </Select>
            </Field>
            <label className="flex items-center gap-1.5 pb-2 text-[12.5px] text-fg-2"><Switch checked={f.required} onChange={(v) => set(i, { required: v })} label={t("skill.field.required")} />{t("skill.field.required")}</label>
            {!disabled && fields.length > 1 && <Button variant="ghost" size="icon" aria-label={`${label} ${i + 1} remove`} onClick={() => onChange(fields.filter((_, j) => j !== i))}><Trash2 className="size-3.5" /></Button>}
          </div>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {f.type === "string" && <Field label={t("skill.field.options")} hint={t("skill.field.optionsHint")}><Input value={(f.options ?? []).join(", ")} dir="auto" onChange={(e) => set(i, { options: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })} /></Field>}
            {(f.type === "string_list" || f.type === "object_list") && <Field label={t("skill.field.minItems")}><Input type="number" min={0} value={f.minItems ?? ""} onChange={(e) => set(i, { minItems: e.target.value === "" ? undefined : Number(e.target.value) })} /></Field>}
            {f.type === "object_list" && (
              <Field label={t("skill.field.itemFields")} hint={t("skill.field.itemFieldsHint")}>
                <Input dir="ltr" value={(f.itemFields ?? []).map((x) => `${x.key}:${x.type}`).join(", ")}
                  onChange={(e) => set(i, { itemFields: e.target.value.split(",").map((x) => x.trim()).filter(Boolean).map((x) => { const [k, ty] = x.split(":"); return { key: k.trim(), label: k.trim(), type: (["number", "boolean"].includes((ty ?? "").trim()) ? ty.trim() : "string") as "string", required: true }; }) })} />
              </Field>
            )}
          </div>
        </fieldset>
      ))}
      {!disabled && <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => onChange([...fields, { key: `field_${fields.length + 1}`, label: "", description: "", type: "string", required: true }])}>{t("skill.addField")}</Button>}
    </div>
  );
}

export function SkillStudio({ skillKey }: { skillKey: string }) {
  const { t, can } = useApp();
  const admin = can("admin");
  const { data, error, loading, reload } = useApi<Detail>(`/api/skills/${skillKey}`);
  const tools = useApi<{ tools: Array<{ name: string; riskLevel: number }> }>("/api/tools");
  const [def, setDef] = useState<SkillDefinition | null>(null);
  const [testInputs, setTestInputs] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "danger" | "warning"; text: string } | null>(null);
  const [results, setResults] = useState<{ version: number; passed: boolean; results: TestResult[] } | null>(null);

  const latest = data?.versions[0] ?? null;
  useEffect(() => {
    if (!data || def) return;
    const d = latest?.definition ?? blankDefinition();
    setDef(structuredClone(d));
    setTestInputs(d.tests.map((x) => JSON.stringify(x.input, null, 2)));
  }, [data, def, latest]);

  if (loading && !data) return <LoadingBlock rows={5} />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  if (!data || !def) return <LoadingBlock rows={5} />;
  const editable = admin && !data.skill.builtin;
  const m = data.metrics;

  const collect = (): SkillDefinition | null => {
    try { return { ...def, tests: def.tests.map((x, i) => ({ name: x.name, input: JSON.parse(testInputs[i] || "{}") })) }; }
    catch { setNotice({ tone: "danger", text: t("skill.badJson") }); return null; }
  };
  const act = async (label: string, fn: () => Promise<unknown>, done?: (r: unknown) => void) => {
    setBusy(label); setNotice(null);
    try { const r = await fn(); done?.(r); await reload(); } catch (e) { setNotice({ tone: "danger", text: (e as Error).message }); } finally { setBusy(null); }
  };
  const save = () => { const d = collect(); if (d) void act("save", () => api(`/api/skills/${skillKey}/definition`, { method: "PUT", body: { definition: d } }), () => { setResults(null); setNotice({ tone: "success", text: t("skill.saved") }); }); };
  const test = () => act("test", () => api(`/api/skills/${skillKey}/test`, { body: {} }), (r) => setResults(r as typeof results));
  const publish = () => latest && act("publish", () => api(`/api/skills/${skillKey}/publish`, { body: { version: latest.version } }), () => setNotice({ tone: "success", text: t("skill.published", { v: latest.version }) }));

  return (
    <div className="space-y-5">
      <Link href="/agents?tab=skills" className="inline-flex items-center gap-1 text-[13px] text-fg-3 hover:text-fg"><ArrowLeft className="size-3.5 rtl:rotate-180" />{t("skill.back")}</Link>
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-[20px] font-semibold text-fg" dir="auto">{data.skill.name} <code className="ms-1 font-mono text-[13px] text-fg-3">{data.skill.key}</code></h1>
            <div className="mt-1 flex flex-wrap gap-2 text-[12px]">
              {data.skill.builtin && <Badge tone="neutral">{t("agents.templates.builtin")}</Badge>}
              {data.skill.publishedVersion ? <Badge tone="success">{t("skill.publishedV", { v: data.skill.publishedVersion })}</Badge> : <Badge tone="warning">{t("skill.notPublished")}</Badge>}
              {latest?.status === "draft" && <Badge tone="info">{t("skill.draftV", { v: latest.version })}</Badge>}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {editable && <Button variant="outline" icon={<Save className="size-4" />} loading={busy === "save"} onClick={save}>{t("skill.saveDraft")}</Button>}
            {admin && latest && <Button variant="secondary" icon={<FlaskConical className="size-4" />} loading={busy === "test"} onClick={test}>{t("skill.runTests")}</Button>}
            {editable && latest?.status === "draft" && <Button icon={<Rocket className="size-4" />} loading={busy === "publish"} onClick={publish}>{t("skill.publish", { v: latest.version })}</Button>}
          </div>
        </div>
        <p className="mt-2 text-[12.5px] text-fg-3">{t("skill.gate")}</p>
        {notice && <div className="mt-3"><Alert tone={notice.tone}>{notice.text}</Alert></div>}
        {results && (
          <div className="mt-3 space-y-2" data-testid="skill-test-results">
            <Alert tone={results.passed ? "success" : "warning"}>{results.passed ? t("skill.testsPassed", { v: results.version }) : t("skill.testsFailed", { v: results.version })}</Alert>
            {results.results.map((r) => (
              <div key={r.name} className="rounded-xl border border-border p-3 text-[13px]">
                <p className="flex items-center gap-2 font-medium text-fg">{r.status === "succeeded" ? <CheckCircle2 className="size-4 text-success" /> : <XCircle className="size-4 text-danger" />}{r.name}<Badge tone={RUN_TONE[r.status]}>{t(`skill.run.${r.status}`)}</Badge></p>
                {r.issues.length > 0 && <ul className="mt-1 list-disc ps-5 text-warning">{r.issues.map((x, i) => <li key={i}><code className="font-mono text-[11.5px]">{x.field}</code> {x.message}</li>)}</ul>}
                {r.output && <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-surface-2 p-2 text-[11.5px]" dir="ltr">{JSON.stringify(r.output, null, 2)}</pre>}
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={t("skill.m.runs")} value={m.runs} />
        <Stat label={t("skill.m.success")} value={m.successRate === null ? "—" : `${m.successRate}%`} tone="success" />
        <Stat label={t("skill.m.duration")} value={m.avgDurationMs === null ? "—" : `${(m.avgDurationMs / 1000).toFixed(1)}s`} />
        <Stat label={t("skill.m.lastUsed")} value={m.lastUsedAt ? timeAgo(m.lastUsedAt, t) : "—"} />
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card><CardHeader title={t("skill.inputs")} description={t("skill.inputsHint")} />
          <div className="px-5 pb-5"><FieldsEditor label="input" fields={def.inputs} disabled={!editable} onChange={(inputs) => setDef({ ...def, inputs })} /></div></Card>
        <Card><CardHeader title={t("skill.outputs")} description={t("skill.outputsHint")} />
          <div className="px-5 pb-5"><FieldsEditor label="output" fields={def.outputs} disabled={!editable} onChange={(outputs) => setDef({ ...def, outputs })} /></div></Card>
      </div>

      <Card>
        <CardHeader title={t("skill.procedure")} description={t("skill.procedureHint")} />
        <fieldset disabled={!editable} className="grid gap-3 px-5 pb-5 md:grid-cols-[2fr_1fr]">
          <Textarea aria-label={t("skill.procedure")} rows={6} value={def.procedure} onChange={(e) => setDef({ ...def, procedure: e.target.value })} dir="auto" />
          <div className="space-y-3">
            <Field label={t("skill.clearance")} hint={t("skill.clearanceHint")}>
              <Select value={def.requiredClearance} onChange={(e) => setDef({ ...def, requiredClearance: e.target.value as SkillDefinition["requiredClearance"] })}>
                {(["internal", "confidential", "restricted"] as const).map((l) => <option key={l} value={l}>{t(`classification.${l}`)}</option>)}
              </Select>
            </Field>
            <Field label={t("skill.tools")} hint={t("skill.toolsHint")}>
              <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
                {(tools.data?.tools ?? []).map((x) => {
                  const on = def.requiredTools.includes(x.name);
                  return <button key={x.name} type="button" aria-pressed={on} onClick={() => setDef({ ...def, requiredTools: on ? def.requiredTools.filter((y) => y !== x.name) : [...def.requiredTools, x.name] })}
                    className={cx("rounded-full border px-2 py-0.5 font-mono text-[11.5px]", on ? "border-accent bg-accent-soft text-accent" : "border-border text-fg-2")}>{x.name}</button>;
                })}
              </div>
            </Field>
          </div>
        </fieldset>
      </Card>

      <Card>
        <CardHeader title={t("skill.tests")} description={t("skill.testsHint")} />
        <div className="space-y-3 px-5 pb-5">
          {def.tests.map((tc, i) => (
            <fieldset key={i} disabled={!editable} className="rounded-xl border border-border p-3" data-test-case={tc.name}>
              <div className="flex items-end gap-2">
                <Field label={t("skill.testName")}><Input value={tc.name} onChange={(e) => setDef({ ...def, tests: def.tests.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} dir="auto" /></Field>
                {editable && <Button size="sm" variant="ghost" onClick={() => setTestInputs(testInputs.map((x, j) => (j === i ? JSON.stringify(sampleFor(def.inputs, "example"), null, 2) : x)))}>{t("skill.sample")}</Button>}
                {editable && <Button size="icon" variant="ghost" aria-label="Remove test" onClick={() => { setDef({ ...def, tests: def.tests.filter((_, j) => j !== i) }); setTestInputs(testInputs.filter((_, j) => j !== i)); }}><Trash2 className="size-3.5" /></Button>}
              </div>
              <Field label={t("skill.testInput")}><Textarea aria-label={`Test input ${i + 1}`} rows={4} className="font-mono text-[12px]" dir="ltr" value={testInputs[i] ?? "{}"} onChange={(e) => setTestInputs(testInputs.map((x, j) => (j === i ? e.target.value : x)))} /></Field>
            </fieldset>
          ))}
          {editable && <Button size="sm" variant="outline" icon={<Plus className="size-3.5" />} onClick={() => { setDef({ ...def, tests: [...def.tests, { name: `Test ${def.tests.length + 1}`, input: {} }] }); setTestInputs([...testInputs, JSON.stringify(sampleFor(def.inputs, "example"), null, 2)]); }}>{t("skill.addTest")}</Button>}
        </div>
      </Card>

      <div className="grid gap-5 lg:grid-cols-[1fr_1.4fr]">
        <Card>
          <CardHeader title={t("skill.versions")} />
          <ul className="divide-y divide-border px-5 pb-3 text-[13px]">
            {data.versions.length === 0 && <li className="py-2 text-fg-3">{t("skill.noVersions")}</li>}
            {data.versions.map((v) => <li key={v.version} className="flex items-center justify-between py-2"><span>v{v.version}</span><span className="flex items-center gap-2 text-fg-3">{timeAgo(v.publishedAt ?? v.createdAt, t)}<StatusBadge status={v.status === "superseded" ? "superseded" : v.status === "published" ? "active" : "draft"} /></span></li>)}
          </ul>
        </Card>
        <Card>
          <CardHeader title={t("skill.history")} />
          <ul className="divide-y divide-border px-5 pb-3 text-[12.5px]" data-testid="skill-runs">
            {data.recentRuns.length === 0 && <li className="py-2 text-fg-3">{t("skill.noRuns")}</li>}
            {data.recentRuns.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="flex items-center gap-2">
                  <Badge tone={RUN_TONE[r.status]}>{t(`skill.run.${r.status}`)}</Badge>
                  {r.isTest ? <span className="text-fg-3">{t("skill.testRun")}: {r.testName}</span> : r.agent ? <AgentName slug={r.agent} /> : null}
                  <span className="text-fg-3">v{r.version}</span>
                  {r.taskId && <Link href={`/tasks/${r.taskId}`} className="text-accent hover:underline">{t("skill.openTask")}</Link>}
                </span>
                <span className="text-fg-3">{r.durationMs !== null ? `${(r.durationMs / 1000).toFixed(1)}s · ` : ""}{timeAgo(r.createdAt, t)}</span>
                {r.issues.length > 0 && <span className="w-full text-warning">{r.issues.map((x) => `${x.field} ${x.message}`).join("; ")}</span>}
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </div>
  );
}

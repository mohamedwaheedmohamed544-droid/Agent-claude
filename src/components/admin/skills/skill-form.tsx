"use client";

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Button, Field, Input, Select, Switch, Tabs, Textarea } from "@/components/ui";
import { DomainOptions, ReasonField, useDomains, type Contract, type SkillContent } from "./shared";

const CAPABILITIES = ["tools", "structured_output", "long_context", "vision", "web_search"] as const;
const CLEARANCE = ["internal", "confidential", "restricted"] as const;
const CLASSIFICATION = ["public", "internal", "confidential", "restricted"] as const;

const CONTRACT_TEMPLATE: Contract = {
  inputs: [{ key: "topic", label: "Topic", description: "", type: "string", required: true }],
  outputs: [{ key: "summary", label: "Summary", description: "", type: "string", required: true }],
  procedure: "Read the topic, then write a concise, factual summary of it in two or three sentences.",
  requiredTools: [],
  requiredClearance: "internal",
  tests: [{ name: "Basic", input: { topic: "Quarterly sales review" } }],
};

export const EMPTY_CONTENT: SkillContent = {
  name: "", nameAr: "", summary: "", description: "", keywords: [], domainKey: null, instructions: "", methodology: "", examples: [],
  evaluationCriteria: [], requiredTools: [], dependencies: [], requiredCapabilities: [], requiredClearance: "internal", outputFormat: "",
  references: [], i18n: {}, classification: "internal",
};

const list = (s: string, sep: RegExp = /[,\n]/) => s.split(sep).map((x) => x.trim()).filter(Boolean);

export interface SkillFormValue { key?: string; content: SkillContent; contract: Contract | null; changeNote?: string; reason: string }

/**
 * Authoring form for a global library skill: the L1/L2 content, an optional executable contract (JSON) and the change
 * note and reason. A JSON mode edits the whole definition (including references and other languages) as one document.
 * The server validates everything again; its `field: issue` messages are shown as returned.
 */
export function SkillForm({ mode, initial, onSubmit, onCancel }: {
  mode: "create" | "edit"; initial?: { content: SkillContent; contract: Contract | null };
  onSubmit: (v: SkillFormValue) => Promise<void>; onCancel?: () => void;
}) {
  const { t } = useT();
  const { data: domains } = useDomains();
  const [view, setView] = useState<"form" | "json">("form");
  const [key, setKey] = useState("");
  const [c, setC] = useState<SkillContent>({ ...EMPTY_CONTENT, ...(initial?.content ?? {}) });
  const [hasContract, setHasContract] = useState(Boolean(initial?.contract));
  const [contractText, setContractText] = useState(JSON.stringify(initial?.contract ?? CONTRACT_TEMPLATE, null, 2));
  const [json, setJson] = useState("");
  const [changeNote, setChangeNote] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Free-text mirrors of list fields so commas and new lines can be typed naturally.
  const [keywords, setKeywords] = useState(c.keywords.join(", "));
  const [tools, setTools] = useState(c.requiredTools.join(", "));
  const [criteria, setCriteria] = useState(c.evaluationCriteria.join("\n"));
  const [deps, setDeps] = useState(c.dependencies.map((d) => `${d.key}${d.required ? "" : "?"}${d.minVersion ? `@${d.minVersion}` : ""}`).join(", "));

  const set = <K extends keyof SkillContent>(k: K, v: SkillContent[K]) => setC((cur) => ({ ...cur, [k]: v }));

  /** Builds { content, contract } from the form fields. */
  const fromForm = (): { content: SkillContent; contract: Contract | null } => {
    const content: SkillContent = {
      ...c, keywords: list(keywords), requiredTools: list(tools), evaluationCriteria: list(criteria, /\n/),
      dependencies: list(deps).map((d) => {
        const m = d.match(/^([a-z][a-z0-9_]*)(\?)?(?:@(\d+))?$/);
        return m ? { key: m[1], required: !m[2], ...(m[3] ? { minVersion: Number(m[3]) } : {}) } : { key: d, required: true };
      }),
    };
    let contract: Contract | null = null;
    if (hasContract) {
      try { contract = JSON.parse(contractText) as Contract; } catch { throw new Error(t("adm.sk.form.contractJsonError")); }
    }
    return { content, contract };
  };
  const applyJson = (text: string) => {
    let parsed: { content?: SkillContent; contract?: Contract | null };
    try { parsed = JSON.parse(text); } catch { throw new Error(t("adm.sk.form.jsonError")); }
    if (!parsed || typeof parsed !== "object" || !parsed.content) throw new Error(t("adm.sk.form.jsonError"));
    const content = { ...EMPTY_CONTENT, ...parsed.content };
    setC(content);
    setKeywords(content.keywords.join(", ")); setTools(content.requiredTools.join(", ")); setCriteria(content.evaluationCriteria.join("\n"));
    setDeps(content.dependencies.map((d) => `${d.key}${d.required ? "" : "?"}${d.minVersion ? `@${d.minVersion}` : ""}`).join(", "));
    setHasContract(Boolean(parsed.contract));
    if (parsed.contract) setContractText(JSON.stringify(parsed.contract, null, 2));
    return { content, contract: parsed.contract ?? null };
  };
  const switchView = (v: "form" | "json") => {
    setErr(null);
    try {
      if (v === "json") setJson(JSON.stringify(fromForm(), null, 2));
      else applyJson(json);
      setView(v);
    } catch (e) { setErr((e as Error).message); }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(null);
    let value: { content: SkillContent; contract: Contract | null };
    try { value = view === "json" ? applyJson(json) : fromForm(); } catch (x) { setErr((x as Error).message); return; }
    if (mode === "create" && !/^[a-z][a-z0-9_]{1,59}$/.test(key)) { setErr(t("adm.sk.form.keyError")); return; }
    setBusy(true);
    try { await onSubmit({ key: mode === "create" ? key : undefined, ...value, changeNote: changeNote.trim() || undefined, reason: reason.trim() }); }
    catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <form onSubmit={submit} className="space-y-5" data-testid="skill-form">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={view} onChange={switchView} items={[{ value: "form", label: t("adm.sk.form.viewForm") }, { value: "json", label: t("adm.sk.form.viewJson") }]} />
        {mode === "edit" && <p className="text-[12.5px] text-fg-3">{t("adm.sk.form.editNote")}</p>}
      </div>

      {mode === "create" && (
        <Field label={t("adm.sk.form.key")} hint={t("adm.sk.form.keyHint")}>
          <Input dir="ltr" value={key} onChange={(e) => setKey(e.target.value.toLowerCase())} required maxLength={60} className="font-mono" data-testid="skill-key" />
        </Field>
      )}

      {view === "json" ? (
        <Field label={t("adm.sk.form.json")} hint={t("adm.sk.form.jsonHint")}>
          <Textarea dir="ltr" rows={22} value={json} onChange={(e) => setJson(e.target.value)} className="font-mono text-[12px]" spellCheck={false} />
        </Field>
      ) : (<>
        <fieldset className="grid gap-4 md:grid-cols-2">
          <legend className="sr-only">{t("adm.sk.form.identity")}</legend>
          <Field label={t("adm.sk.form.name")}><Input value={c.name} onChange={(e) => set("name", e.target.value)} required maxLength={80} /></Field>
          <Field label={t("adm.sk.form.nameAr")}><Input dir="rtl" lang="ar" value={c.nameAr} onChange={(e) => set("nameAr", e.target.value)} required maxLength={80} /></Field>
          <div className="md:col-span-2">
            <Field label={t("adm.sk.form.summary")} hint={t("adm.sk.form.summaryHint", { n: c.summary.trim().length })}>
              <Input value={c.summary} onChange={(e) => set("summary", e.target.value)} required minLength={10} maxLength={300} />
            </Field>
          </div>
          <div className="md:col-span-2">
            <Field label={t("adm.sk.form.description")}><Textarea rows={2} value={c.description} onChange={(e) => set("description", e.target.value)} maxLength={2000} /></Field>
          </div>
          <Field label={t("adm.sk.form.domain")}>
            <Select value={c.domainKey ?? ""} onChange={(e) => set("domainKey", e.target.value || null)}>
              <option value="">{t("adm.sk.form.noDomain")}</option>
              {domains && <DomainOptions nodes={domains.domains} />}
            </Select>
          </Field>
          <Field label={t("adm.sk.form.keywords")} hint={t("adm.sk.form.commaHint")}><Input value={keywords} onChange={(e) => setKeywords(e.target.value)} /></Field>
        </fieldset>

        <fieldset className="space-y-4">
          <legend className="mb-2 text-[13px] font-semibold text-fg">{t("adm.sk.form.method")}</legend>
          <Field label={t("adm.sk.form.instructions")} hint={t("adm.sk.form.instructionsHint")}>
            <Textarea rows={6} value={c.instructions} onChange={(e) => set("instructions", e.target.value)} required minLength={10} maxLength={20000} />
          </Field>
          <Field label={t("adm.sk.form.methodology")}><Textarea rows={3} value={c.methodology} onChange={(e) => set("methodology", e.target.value)} maxLength={20000} /></Field>
          <Field label={t("adm.sk.form.outputFormat")}><Textarea rows={2} value={c.outputFormat} onChange={(e) => set("outputFormat", e.target.value)} maxLength={2000} /></Field>
          <Field label={t("adm.sk.form.criteria")} hint={t("adm.sk.form.lineHint")}><Textarea rows={3} value={criteria} onChange={(e) => setCriteria(e.target.value)} /></Field>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-fg-2">{t("adm.sk.form.examples")}</span>
              <Button type="button" size="sm" variant="outline" icon={<Plus className="size-3.5" />} disabled={c.examples.length >= 10}
                onClick={() => set("examples", [...c.examples, { title: "", input: "", output: "" }])}>{t("adm.sk.form.addExample")}</Button>
            </div>
            {c.examples.map((ex, i) => (
              <div key={i} className="grid gap-2 rounded-xl border border-border p-3 md:grid-cols-3">
                <Field label={t("adm.sk.form.exTitle")}><Input value={ex.title} onChange={(e) => set("examples", c.examples.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} /></Field>
                <Field label={t("adm.sk.form.exInput")}><Textarea rows={2} value={ex.input} onChange={(e) => set("examples", c.examples.map((x, j) => (j === i ? { ...x, input: e.target.value } : x)))} /></Field>
                <div className="flex items-end gap-2">
                  <div className="flex-1"><Field label={t("adm.sk.form.exOutput")}><Textarea rows={2} value={ex.output} onChange={(e) => set("examples", c.examples.map((x, j) => (j === i ? { ...x, output: e.target.value } : x)))} /></Field></div>
                  <Button type="button" size="icon" variant="ghost" aria-label={t("adm.sk.remove")} onClick={() => set("examples", c.examples.filter((_, j) => j !== i))}><Trash2 className="size-4" /></Button>
                </div>
              </div>
            ))}
          </div>
        </fieldset>

        <fieldset className="grid gap-4 md:grid-cols-2">
          <legend className="mb-2 text-[13px] font-semibold text-fg">{t("adm.sk.form.requirements")}</legend>
          <Field label={t("adm.sk.form.tools")} hint={t("adm.sk.form.toolsHint")}><Input dir="ltr" value={tools} onChange={(e) => setTools(e.target.value)} className="font-mono text-[12.5px]" /></Field>
          <Field label={t("adm.sk.form.dependencies")} hint={t("adm.sk.form.depsHint")}><Input dir="ltr" value={deps} onChange={(e) => setDeps(e.target.value)} className="font-mono text-[12.5px]" /></Field>
          <Field label={t("adm.sk.form.clearance")}>
            <Select value={c.requiredClearance} onChange={(e) => set("requiredClearance", e.target.value)}>
              {CLEARANCE.map((x) => <option key={x} value={x}>{t(`adm.sk.clearance.${x}`)}</option>)}
            </Select>
          </Field>
          <Field label={t("adm.sk.form.classification")}>
            <Select value={c.classification} onChange={(e) => set("classification", e.target.value)}>
              {CLASSIFICATION.map((x) => <option key={x} value={x}>{t(`adm.sk.class.${x}`)}</option>)}
            </Select>
          </Field>
          <div className="md:col-span-2">
            <span className="mb-1.5 block text-[13px] font-medium text-fg-2">{t("adm.sk.form.capabilities")}</span>
            <div className="flex flex-wrap gap-3">
              {CAPABILITIES.map((cap) => (
                <label key={cap} className="inline-flex items-center gap-2 text-[13px] text-fg-2">
                  <input type="checkbox" className="size-4 accent-[var(--accent)]" checked={c.requiredCapabilities.includes(cap)}
                    onChange={(e) => set("requiredCapabilities", e.target.checked ? [...c.requiredCapabilities, cap] : c.requiredCapabilities.filter((x) => x !== cap))} />
                  {t(`adm.sk.cap.${cap}`)}
                </label>
              ))}
            </div>
          </div>
        </fieldset>

        <fieldset className="space-y-3 rounded-xl border border-border p-4">
          <legend className="px-1 text-[13px] font-semibold text-fg">{t("adm.sk.form.contract")}</legend>
          <div className="flex items-center justify-between gap-3">
            <p className="text-[12.5px] text-fg-3">{t("adm.sk.form.contractHint")}</p>
            <Switch checked={hasContract} onChange={setHasContract} label={t("adm.sk.form.contract")} />
          </div>
          {hasContract && (
            <Field label={t("adm.sk.form.contractJson")} hint={t("adm.sk.form.contractJsonHint")}>
              <Textarea dir="ltr" rows={14} value={contractText} onChange={(e) => setContractText(e.target.value)} className="font-mono text-[12px]" spellCheck={false} />
            </Field>
          )}
        </fieldset>
      </>)}

      <div className="grid gap-4 md:grid-cols-2">
        <Field label={t("adm.sk.form.changeNote")}><Input value={changeNote} onChange={(e) => setChangeNote(e.target.value)} maxLength={500} /></Field>
        <ReasonField value={reason} onChange={setReason} />
      </div>
      {err && <Alert tone="danger" title={t("adm.sk.form.error")}><span className="whitespace-pre-wrap break-words" data-testid="skill-form-error">{err}</span></Alert>}
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>{t("adm.sk.cancel")}</Button>}
        <Button type="submit" loading={busy} disabled={reason.trim().length < 3}>{mode === "create" ? t("adm.sk.form.create") : t("adm.sk.form.saveDraft")}</Button>
      </div>
    </form>
  );
}

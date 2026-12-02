"use client";

import { SkillQualitySection } from "./intelligence-tab";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { ArrowLeft, GitCompare, Pencil, Power, RotateCcw, Sparkles } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Dialog, ErrorState, Field, PageHeader, Select, Skeleton, Stat, Table, Tabs, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { useDate } from "../audit-table";
import { decisionTone } from "./overview-tab";
import { RulesPanel } from "./assignments-tab";
import { GovernanceSection, ResourcesSection, TestingSection } from "./skill-detail-sections";
import { SkillForm } from "./skill-form";
import {
  EnabledBadge, Json, Mono, ReasonDialog, ReportView, RunStatusBadge, StageBadge, pct, skillsApi, useNum, useSkillName, useUsd,
  type Rule, type SkillMeta, type Stage, type Usage, type VersionDetail, type VersionReport,
} from "./shared";

export interface HistoryRow { version: number; stage: Stage; contentHash: string | null; changeNote: string | null; executable: boolean; createdAt: string; publishedAt: string | null; resources: number }
interface ReviewRow { version: number; fromStage: string; toStage: string; decision: string; reason: string | null; report: unknown; actor: string; createdAt: string }
interface RunRow { id: string; version: number; status: string; errorKind: string | null; isTest: boolean; testName: string | null; agent: string | null; workspace: string | null; attempts: number; tier: string | null; model: string | null; inputTokens: number; outputTokens: number; costUsd: number; durationMs: number | null; inPlan: boolean; createdAt: string }
export interface SkillDetail {
  meta: SkillMeta; history: HistoryRow[]; active: VersionDetail | null; latest: VersionDetail | null; reviews: ReviewRow[]; rules: Rule[];
  usage30d: Usage | null; runs: RunRow[]; usedBy: string[]; readOnly: boolean;
}

const SECTIONS = ["definition", "versions", "governance", "testing", "resources", "assignments", "usage", "quality", "reviews"] as const;
type Section = (typeof SECTIONS)[number];

/** One skill in the owner's Skills center: definition, versions, governance, tests, resources, assignments, usage, reviews. */
export function SkillDetailView({ skillKey, workspace }: { skillKey: string; workspace?: string }) {
  const { t } = useT();
  const nameOf = useSkillName();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const raw = params.get("section");
  const section: Section = (SECTIONS as readonly string[]).includes(raw ?? "") ? (raw as Section) : "definition";
  const { data, error, reload } = useApi<SkillDetail>(`/api/admin/skills/${encodeURIComponent(skillKey)}${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`);
  const [toggle, setToggle] = useState<null | "enable" | "disable" | "deprecate" | "restore" | "make_available" | "restrict">(null);
  const [msg, setMsg] = useState<string | null>(params.get("created") ? t("adm.sk.det.created") : null);
  const go = (s: Section) => router.replace(`${pathname}?${new URLSearchParams({ ...(workspace ? { workspace } : {}), section: s })}`, { scroll: false });

  if (error) return <div className="space-y-4"><BackLink /><ErrorState error={error} onRetry={reload} /></div>;
  if (!data) return <div className="space-y-4"><BackLink /><Skeleton className="h-24" /><Skeleton className="h-64" /></div>;
  const m = data.meta;
  const isWorkspace = m.workspaceId !== null;
  const items = SECTIONS.filter((s) => !isWorkspace || s === "definition" || s === "versions" || s === "usage" || s === "reviews");

  return (
    <div className="space-y-6" data-testid="skill-detail" data-key={m.key}>
      <BackLink />
      <PageHeader icon={<Sparkles className="size-5" aria-hidden />} title={<bdi>{nameOf(m)}</bdi>}
        description={<span className="flex flex-col gap-2"><span>{m.summary}</span>
          <span className="flex flex-wrap items-center gap-1.5">
            <Mono className="text-fg-2">{m.key}</Mono>
            <StageBadge stage={m.lifecycle} testId="skill-lifecycle" />
            <EnabledBadge enabled={m.enabled} />
            {m.executable && <Badge tone="accent">{t("adm.sk.executable")}</Badge>}
            {m.builtin && <Badge>{t("adm.sk.builtin")}</Badge>}
            {isWorkspace && <Badge tone="info">{t("adm.sk.workspaceBadge")}</Badge>}
            {!m.builtin && <Badge>{t(`adm.sk.source.${m.source?.kind ?? "authored"}`)}</Badge>}
            {m.activeVersion && <Badge tone="success">{t("adm.sk.det.activeV", { v: m.activeVersion })}</Badge>}
            {!isWorkspace && <span data-testid="skill-availability"><Badge tone={m.availability === "all" ? "info" : "warning"}>{t(m.availability === "all" ? "adm.sk.avail.all" : "adm.sk.avail.restricted")}</Badge></span>}
          </span></span>}
        actions={!isWorkspace && (<>
          <Button variant="outline" onClick={() => setToggle(m.availability === "all" ? "restrict" : "make_available")} data-testid="toggle-availability">{t(m.availability === "all" ? "adm.sk.gov.restrict" : "adm.sk.gov.make_available")}</Button>
          <Button variant="outline" icon={<Power className="size-4" />} onClick={() => setToggle(m.enabled ? "disable" : "enable")} data-testid="toggle-enabled">{m.enabled ? t("adm.sk.disable") : t("adm.sk.enable")}</Button>
          {!m.builtin && m.lifecycle === "active" && <Button variant="outline" onClick={() => setToggle("deprecate")}>{t("adm.sk.gov.deprecate")}</Button>}
          {!m.builtin && m.lifecycle === "deprecated" && <Button variant="outline" icon={<RotateCcw className="size-4" />} onClick={() => setToggle("restore")}>{t("adm.sk.gov.restore")}</Button>}
        </>)} />
      {data.readOnly && <Alert tone="info">{isWorkspace ? t("adm.sk.det.workspaceReadOnly") : t("adm.sk.det.builtinReadOnly")}</Alert>}
      {msg && <Alert tone="success">{msg}</Alert>}

      <Tabs value={section} onChange={go} items={items.map((s) => ({ value: s, label: t(`adm.sk.det.tab.${s}`), count: s === "versions" ? data.history.length : s === "assignments" ? data.rules.length : undefined }))} />

      {section === "definition" && <DefinitionSection data={data} onSaved={async (v) => { setMsg(t("adm.sk.det.draftSaved", { v })); await reload(); go("governance"); }} />}
      {section === "versions" && <VersionsSection data={data} onChanged={async (text) => { setMsg(text); await reload(); }} />}
      {section === "governance" && <GovernanceSection data={data} onChanged={async (text) => { setMsg(text); await reload(); }} />}
      {section === "testing" && <TestingSection data={data} />}
      {section === "resources" && <ResourcesSection data={data} />}
      {section === "assignments" && <RulesPanel skillKey={m.key} />}
      {section === "usage" && <UsageSection data={data} />}
      {section === "quality" && <SkillQualitySection skillKey={m.key} versions={data.history.map((h) => h.version)} />}
      {section === "reviews" && <ReviewsSection reviews={data.reviews} />}

      <ReasonDialog open={!!toggle} onClose={() => setToggle(null)} tone={toggle === "disable" || toggle === "deprecate" || toggle === "make_available" ? "danger" : "primary"}
        title={toggle ? t(`adm.sk.gov.title.${toggle}`, { name: m.name }) : ""} description={toggle ? t(`adm.sk.gov.body.${toggle}`) : undefined}
        confirmLabel={toggle ? t(toggle === "enable" ? "adm.sk.enable" : toggle === "disable" ? "adm.sk.disable" : `adm.sk.gov.${toggle}`) : ""}
        onConfirm={async (reason) => {
          await skillsApi(`/${m.key}/governance`, "POST", { action: toggle, reason });
          setToggle(null); setMsg(t(`adm.sk.gov.done.${toggle}`)); await reload();
        }} />
    </div>
  );
}

function BackLink() {
  const { t } = useT();
  return <Link href="/admin-panel/skills?tab=library" className="inline-flex items-center gap-1.5 text-[13px] text-fg-3 hover:text-fg"><ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />{t("adm.sk.det.back")}</Link>;
}

// ───────────────────────── definition ─────────────────────────

function DefinitionSection({ data, onSaved }: { data: SkillDetail; onSaved: (version: number) => Promise<void> }) {
  const { t } = useT();
  const candidates = [data.latest, data.active].filter(Boolean) as VersionDetail[];
  const [which, setWhich] = useState<number>(candidates[0]?.version ?? 0);
  const [editing, setEditing] = useState(false);
  const v = candidates.find((c) => c.version === which) ?? candidates[0] ?? null;
  if (!v) return <Card className="p-5 text-sm text-fg-3">{t("adm.sk.det.noVersion")}</Card>;
  const base = data.latest ?? data.active!;

  if (editing) {
    return (
      <Card className="p-5">
        <h3 className="mb-1 text-[15px] font-semibold text-fg">{t("adm.sk.det.editTitle")}</h3>
        <p className="mb-4 text-[13px] text-fg-3">{base.stage === "draft" ? t("adm.sk.det.editDraft", { v: base.version }) : t("adm.sk.det.editNew", { v: data.meta.latestVersion + 1 })}</p>
        <SkillForm mode="edit" initial={{ content: base.content, contract: base.contract }} onCancel={() => setEditing(false)}
          onSubmit={async (f) => {
            const r = await api<VersionDetail>(`/api/admin/skills/${data.meta.key}`, { method: "PUT", body: { content: f.content, contract: f.contract, changeNote: f.changeNote, reason: f.reason } });
            setEditing(false); await onSaved(r.version);
          }} />
      </Card>
    );
  }
  const c = v.content;
  return (
    <div className="space-y-4" data-testid="skill-definition">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {candidates.length > 1 && (
            <Select aria-label={t("adm.sk.col.version")} value={String(which)} onChange={(e) => setWhich(Number(e.target.value))} className="w-auto">
              {candidates.map((x) => <option key={x.version} value={x.version}>{`v${x.version} · ${t(`adm.sk.stage.${x.stage}`)}`}</option>)}
            </Select>
          )}
          <StageBadge stage={v.stage} />
          <Mono className="text-fg-3" >{v.contentHash.slice(0, 12)}</Mono>
        </div>
        {!data.readOnly && <Button icon={<Pencil className="size-4" />} onClick={() => setEditing(true)} data-testid="edit-skill">{t("adm.sk.det.edit")}</Button>}
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="space-y-4 p-5 lg:col-span-2">
          <Def label={t("adm.sk.form.name")}>{c.name}</Def>
          <Def label={t("adm.sk.form.nameAr")}><span dir="rtl" lang="ar">{c.nameAr}</span></Def>
          <Def label={t("adm.sk.form.summary")}>{c.summary}</Def>
          {c.description && <Def label={t("adm.sk.form.description")}>{c.description}</Def>}
          <Def label={t("adm.sk.form.instructions")}><pre className="whitespace-pre-wrap break-words font-sans text-[13.5px] text-fg-2">{c.instructions}</pre></Def>
          {c.methodology && <Def label={t("adm.sk.form.methodology")}><pre className="whitespace-pre-wrap break-words font-sans text-[13.5px] text-fg-2">{c.methodology}</pre></Def>}
          {c.outputFormat && <Def label={t("adm.sk.form.outputFormat")}>{c.outputFormat}</Def>}
          {c.evaluationCriteria?.length > 0 && <Def label={t("adm.sk.form.criteria")}><ul className="list-disc space-y-0.5 ps-5">{c.evaluationCriteria.map((x, i) => <li key={i}>{x}</li>)}</ul></Def>}
          {c.examples?.length > 0 && (
            <Def label={t("adm.sk.form.examples")}>
              <div className="space-y-2">{c.examples.map((ex, i) => (
                <div key={i} className="rounded-xl border border-border p-3 text-[13px]">
                  <p className="font-medium text-fg">{ex.title}</p>
                  <p className="mt-1 text-fg-3">{t("adm.sk.form.exInput")}: <span className="text-fg-2">{ex.input}</span></p>
                  <p className="mt-1 text-fg-3">{t("adm.sk.form.exOutput")}: <span className="text-fg-2">{ex.output}</span></p>
                </div>
              ))}</div>
            </Def>
          )}
        </Card>
        <Card className="space-y-4 p-5">
          <Def label={t("adm.sk.col.domain")}>{data.meta.domainPath.length ? <Mono>{data.meta.domainPath.join(" › ")}</Mono> : "—"}</Def>
          <Def label={t("adm.sk.form.keywords")}>{c.keywords?.length ? <span className="flex flex-wrap gap-1">{c.keywords.map((k) => <Badge key={k}>{k}</Badge>)}</span> : "—"}</Def>
          <Def label={t("adm.sk.form.tools")}>{c.requiredTools?.length ? <span className="flex flex-wrap gap-1">{c.requiredTools.map((k) => <Badge key={k}><bdi className="font-mono">{k}</bdi></Badge>)}</span> : "—"}</Def>
          <Def label={t("adm.sk.form.dependencies")}>{c.dependencies?.length ? <span className="flex flex-wrap gap-1">{c.dependencies.map((d) => <Link key={d.key} href={`/admin-panel/skills/${d.key}`}><Badge tone={d.required ? "accent" : "neutral"}><bdi className="font-mono">{d.key}{d.minVersion ? ` ≥v${d.minVersion}` : ""}</bdi></Badge></Link>)}</span> : "—"}</Def>
          {data.usedBy.length > 0 && <Def label={t("adm.sk.dep.usedBy")}><span className="flex flex-wrap gap-1">{data.usedBy.map((k) => <Link key={k} href={`/admin-panel/skills/${k}`}><Badge><bdi className="font-mono">{k}</bdi></Badge></Link>)}</span></Def>}
          <Def label={t("adm.sk.form.capabilities")}>{c.requiredCapabilities?.length ? c.requiredCapabilities.map((x) => t(`adm.sk.cap.${x}`)).join(" · ") : "—"}</Def>
          <Def label={t("adm.sk.form.clearance")}>{t(`adm.sk.clearance.${c.requiredClearance}`)}</Def>
          <Def label={t("adm.sk.form.classification")}>{t(`adm.sk.class.${c.classification}`)}</Def>
          {c.references?.length > 0 && <Def label={t("adm.sk.det.references")}><ul className="space-y-1">{c.references.map((r, i) => <li key={i}>{r.url ? <a className="text-accent hover:underline" href={r.url} target="_blank" rel="noreferrer noopener">{r.title}</a> : r.title}{r.resource && <Mono className="ms-1 text-fg-3">{r.resource}</Mono>}</li>)}</ul></Def>}
          {data.meta.source?.origin && <Def label={t("adm.sk.det.origin")}><Mono className="break-all">{data.meta.source.origin}</Mono>{data.meta.source.license && <span className="block text-[12px] text-fg-3">{data.meta.source.license}</span>}</Def>}
        </Card>
      </div>
      <Card>
        <CardHeader title={t("adm.sk.form.contract")} description={v.contract ? t("adm.sk.det.contractYes") : t("adm.sk.det.contractNo")} />
        {v.contract && (
          <div className="grid gap-4 px-5 pb-5 md:grid-cols-2">
            <FieldsTable title={t("adm.sk.det.inputs")} fields={v.contract.inputs} />
            <FieldsTable title={t("adm.sk.det.outputs")} fields={v.contract.outputs} />
            <div className="md:col-span-2"><Def label={t("adm.sk.det.procedure")}><pre className="whitespace-pre-wrap break-words font-sans text-[13.5px] text-fg-2">{v.contract.procedure}</pre></Def></div>
          </div>
        )}
      </Card>
    </div>
  );
}

function FieldsTable({ title, fields }: { title: string; fields: Array<{ key: string; label: string; type: string; required?: boolean }> }) {
  const { t } = useT();
  return (
    <div>
      <p className="mb-1.5 text-[13px] font-semibold text-fg">{title}</p>
      <ul className="divide-y divide-border rounded-xl border border-border text-[13px]">
        {fields.map((f) => (
          <li key={f.key} className="flex items-center justify-between gap-2 px-3 py-2">
            <span><Mono className="text-fg">{f.key}</Mono> <span className="text-fg-3">{f.label}</span></span>
            <span className="flex gap-1"><Badge>{f.type}</Badge>{f.required !== false && <Badge tone="accent">{t("adm.sk.det.required")}</Badge>}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Def({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-1 text-[12px] font-medium uppercase tracking-wide text-fg-3">{label}</p>
      <div className="text-[13.5px] text-fg-2">{children}</div>
    </div>
  );
}

// ───────────────────────── versions ─────────────────────────

function VersionsSection({ data, onChanged }: { data: SkillDetail; onChanged: (msg: string) => Promise<void> }) {
  const { t } = useT();
  const fmt = useDate();
  const isWorkspace = data.meta.workspaceId !== null;
  const versions = data.history.map((h) => h.version);
  const [from, setFrom] = useState(versions[1] ?? versions[0] ?? 0);
  const [to, setTo] = useState(versions[0] ?? 0);
  const [diff, setDiff] = useState<Array<{ field: string; before: unknown; after: unknown }> | null>(null);
  const [diffErr, setDiffErr] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  const [viewing, setViewing] = useState<(VersionDetail & { report: VersionReport }) | null>(null);
  const [rollback, setRollback] = useState<number | null>(null);

  const compare = async () => {
    setComparing(true); setDiffErr(null);
    try { setDiff((await api<{ changes: Array<{ field: string; before: unknown; after: unknown }> }>(`/api/admin/skills/${data.meta.key}/compare?from=${from}&to=${to}`)).changes); }
    catch (e) { setDiffErr((e as Error).message); } finally { setComparing(false); }
  };
  const view = async (v: number) => {
    try { setViewing(await api(`/api/admin/skills/${data.meta.key}/versions/${v}`)); } catch (e) { setDiffErr((e as Error).message); }
  };

  return (
    <div className="space-y-4" data-testid="skill-versions">
      <Card>
        <CardHeader title={t("adm.sk.ver.history")} description={t("adm.sk.ver.historyDesc")} />
        {!data.history.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.det.noVersion")}</p> : (
          <Table>
            <thead><tr><Th>{t("adm.sk.col.version")}</Th><Th>{t("adm.sk.col.stage")}</Th><Th>{t("adm.sk.ver.note")}</Th><Th>{t("adm.sk.ver.details")}</Th><Th>{t("adm.sk.ver.created")}</Th><Th>{t("adm.sk.ver.published")}</Th><Th /></tr></thead>
            <tbody>{data.history.map((h) => (
              <tr key={h.version} data-testid="version-row" data-version={h.version}>
                <Td className="font-medium tabular-nums text-fg">v{h.version}</Td>
                <Td><StageBadge stage={h.stage} testId={`version-stage-${h.version}`} /></Td>
                <Td className="max-w-[16rem] text-[12.5px]">{h.changeNote ?? "—"}</Td>
                <Td className="text-[12.5px]">
                  <span className="flex flex-wrap gap-1">{h.executable && <Badge tone="accent">{t("adm.sk.executable")}</Badge>}{h.resources > 0 && <Badge>{t("adm.sk.ver.resources", { n: h.resources })}</Badge>}</span>
                  {h.contentHash && <Mono className="text-fg-3">{h.contentHash.slice(0, 12)}</Mono>}
                </Td>
                <Td className="whitespace-nowrap text-[12.5px]">{fmt(h.createdAt)}</Td>
                <Td className="whitespace-nowrap text-[12.5px]">{h.publishedAt ? fmt(h.publishedAt) : "—"}</Td>
                <Td className="whitespace-nowrap text-end">
                  {!isWorkspace && <Button size="sm" variant="ghost" onClick={() => view(h.version)}>{t("adm.sk.ver.view")}</Button>}
                  {!data.readOnly && h.stage === "superseded" && <Button size="sm" variant="outline" icon={<RotateCcw className="size-3.5" />} onClick={() => setRollback(h.version)}>{t("adm.sk.ver.rollback")}</Button>}
                </Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </Card>

      {!isWorkspace && versions.length > 1 && (
        <Card>
          <CardHeader title={t("adm.sk.ver.compare")} description={t("adm.sk.ver.compareDesc")} />
          <div className="flex flex-wrap items-end gap-3 px-5 pb-4">
            <Field label={t("adm.sk.ver.from")}><Select value={String(from)} onChange={(e) => setFrom(Number(e.target.value))}>{versions.map((v) => <option key={v} value={v}>v{v}</option>)}</Select></Field>
            <Field label={t("adm.sk.ver.to")}><Select value={String(to)} onChange={(e) => setTo(Number(e.target.value))}>{versions.map((v) => <option key={v} value={v}>v{v}</option>)}</Select></Field>
            <Button variant="outline" icon={<GitCompare className="size-4" />} loading={comparing} disabled={from === to} onClick={compare}>{t("adm.sk.ver.compareBtn")}</Button>
          </div>
          {diffErr && <div className="px-5 pb-4"><Alert tone="danger">{diffErr}</Alert></div>}
          {diff && (diff.length === 0 ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.ver.same")}</p> : (
            <div className="space-y-3 px-5 pb-5" data-testid="version-diff">
              {diff.map((d) => (
                <div key={d.field} className="rounded-xl border border-border">
                  <p className="border-b border-border px-3 py-2"><Mono className="text-fg">{d.field}</Mono></p>
                  <div className="grid gap-2 p-3 md:grid-cols-2">
                    <div><p className="mb-1 text-[12px] text-danger">{t("adm.sk.ver.before", { v: from })}</p><Json value={d.before ?? "—"} className="bg-danger-soft/40" /></div>
                    <div><p className="mb-1 text-[12px] text-success">{t("adm.sk.ver.after", { v: to })}</p><Json value={d.after ?? "—"} className="bg-success-soft/40" /></div>
                  </div>
                </div>
              ))}
            </div>
          ))}
        </Card>
      )}

      <Dialog open={!!viewing} onClose={() => setViewing(null)} size="xl" title={viewing ? t("adm.sk.ver.viewTitle", { v: viewing.version }) : ""}>
        {viewing && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2"><StageBadge stage={viewing.stage} />{viewing.changeNote && <span className="text-[13px] text-fg-3">{viewing.changeNote}</span>}</div>
            <ReportView report={viewing.report ?? {}} />
            <Json value={{ content: viewing.content, contract: viewing.contract }} className="max-h-[50vh]" />
          </div>
        )}
      </Dialog>

      <ReasonDialog open={rollback !== null} onClose={() => setRollback(null)} tone="danger" title={t("adm.sk.ver.rollbackTitle", { v: rollback ?? 0 })}
        description={t("adm.sk.ver.rollbackBody")} confirmLabel={t("adm.sk.ver.rollback")}
        onConfirm={async (reason) => {
          await skillsApi(`/${data.meta.key}/governance`, "POST", { action: "rollback", version: rollback, reason });
          const v = rollback; setRollback(null); await onChanged(t("adm.sk.ver.rolledBack", { v: v ?? 0 }));
        }} />
    </div>
  );
}

// ───────────────────────── usage & reviews ─────────────────────────

function UsageSection({ data }: { data: SkillDetail }) {
  const { t } = useT();
  const fmt = useDate();
  const usd = useUsd();
  const num = useNum();
  const u = data.usage30d;
  return (
    <div className="space-y-4" data-testid="skill-usage">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={t("adm.sk.an.runs")} value={num(u?.runs ?? 0)} hint={t("adm.sk.det.last30")} />
        <Stat label={t("adm.sk.an.success")} value={pct(u?.successRate ?? null)} tone="success" hint={u ? t("adm.sk.an.failLine", { f: u.failed, i: u.invalid, b: u.blocked, r: u.retries }) : undefined} />
        <Stat label={t("adm.sk.an.cost")} value={usd(u?.costUsd ?? 0)} tone="neutral" hint={u ? t("adm.sk.det.tokens", { i: num(u.inputTokens), o: num(u.outputTokens) }) : undefined} />
        <Stat label={t("adm.sk.an.reach")} value={num(u?.workspaces ?? 0)} tone="info" hint={u ? t("adm.sk.an.reachLine", { ws: u.workspaces, agents: u.agents }) : undefined} />
      </div>
      <Card>
        <CardHeader title={t("adm.sk.det.runs")} description={t("adm.sk.det.runsDesc")} />
        {!data.runs.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.an.noRuns")}</p> : (
          <Table>
            <thead><tr><Th>{t("adm.sk.col.when")}</Th><Th>{t("adm.sk.col.version")}</Th><Th>{t("adm.sk.col.status")}</Th><Th>{t("adm.sk.det.agent")}</Th><Th>{t("adm.sk.rules.workspace")}</Th><Th>{t("adm.sk.an.latency")}</Th><Th>{t("adm.sk.an.cost")}</Th></tr></thead>
            <tbody>{data.runs.map((r) => (
              <tr key={r.id} data-testid="run-row">
                <Td className="whitespace-nowrap text-[12.5px]">{fmt(r.createdAt)}</Td>
                <Td className="tabular-nums">v{r.version}</Td>
                <Td><span className="flex flex-wrap items-center gap-1"><RunStatusBadge status={r.status} />{r.isTest && <Badge tone="info">{t("adm.sk.det.test")}{r.testName ? `: ${r.testName}` : ""}</Badge>}{r.errorKind && <Mono className="text-fg-3">{r.errorKind}</Mono>}</span></Td>
                <Td className="text-[12.5px]">{r.agent ? <Mono>{r.agent}</Mono> : "—"}</Td>
                <Td className="text-[12.5px]">{r.workspace ? <Mono>{r.workspace}</Mono> : "—"}</Td>
                <Td className="tabular-nums text-[12.5px]">{r.durationMs !== null ? `${num(r.durationMs)} ms` : "—"}</Td>
                <Td className="tabular-nums text-[12.5px]">{usd(Number(r.costUsd))}</Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

function ReviewsSection({ reviews }: { reviews: ReviewRow[] }) {
  const { t } = useT();
  const fmt = useDate();
  const [open, setOpen] = useState<ReviewRow | null>(null);
  return (
    <Card data-testid="skill-reviews">
      <CardHeader title={t("adm.sk.det.reviews")} description={t("adm.sk.det.reviewsDesc")} />
      {!reviews.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.ov.recentEmpty")}</p> : (
        <Table>
          <thead><tr><Th>{t("adm.sk.col.when")}</Th><Th>{t("adm.sk.col.version")}</Th><Th>{t("adm.sk.col.decision")}</Th><Th>{t("adm.sk.col.transition")}</Th><Th>{t("adm.sk.reason")}</Th><Th>{t("adm.sk.det.actor")}</Th><Th /></tr></thead>
          <tbody>{reviews.map((r, i) => (
            <tr key={i} data-testid="review-row">
              <Td className="whitespace-nowrap text-[12.5px]">{fmt(r.createdAt)}</Td>
              <Td className="tabular-nums">v{r.version}</Td>
              <Td><Badge tone={decisionTone(r.decision)}>{t(`adm.sk.decision.${r.decision}`)}</Badge></Td>
              <Td className="whitespace-nowrap text-[12.5px]">{t(`adm.sk.stage.${r.fromStage}`)} → {t(`adm.sk.stage.${r.toStage}`)}</Td>
              <Td className="max-w-[18rem] text-[12.5px]">{r.reason ?? "—"}</Td>
              <Td className="text-[12.5px]"><Mono>{r.actor}</Mono></Td>
              <Td className="text-end">{!!r.report && Object.keys(r.report as object).length > 0 && <Button size="sm" variant="ghost" onClick={() => setOpen(r)}>{t("adm.sk.det.report")}</Button>}</Td>
            </tr>
          ))}</tbody>
        </Table>
      )}
      <Dialog open={!!open} onClose={() => setOpen(null)} size="lg" title={t("adm.sk.det.report")}>{open && <Json value={open.report} />}</Dialog>
    </Card>
  );
}

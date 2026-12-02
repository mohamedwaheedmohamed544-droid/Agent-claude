"use client";

import { useEffect, useRef, useState } from "react";
import { Check, FileText, FlaskConical, Send, ShieldCheck, Trash2, Upload, X } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Dialog, ErrorState, Field, Input, Select, Skeleton, Table, Td, Th, cx } from "@/components/ui";
import { api } from "@/lib/client/api";
import { formatBytes, useApi } from "@/lib/client/hooks";
import {
  Json, Mono, ReasonDialog, ReportView, StageBadge, TestResultsTable, readFileBase64, skillsApi,
  type Screening, type TestRun, type Validation, type VersionDetail, type VersionReport,
} from "./shared";
import type { SkillDetail } from "./skill-detail-view";

type VersionWithReport = VersionDetail & { report: VersionReport };
const PIPELINE = ["draft", "validation", "testing", "review", "approved", "active"] as const;

function VersionPicker({ data, value, onChange }: { data: SkillDetail; value: number; onChange: (v: number) => void }) {
  const { t } = useT();
  return (
    <Select aria-label={t("adm.sk.col.version")} value={String(value)} onChange={(e) => onChange(Number(e.target.value))} className="w-auto">
      {data.history.map((h) => <option key={h.version} value={h.version}>{`v${h.version} · ${t(`adm.sk.stage.${h.stage}`)}`}</option>)}
    </Select>
  );
}

function useVersion(key: string, version: number) {
  return useApi<VersionWithReport>(version ? `/api/admin/skills/${key}/versions/${version}` : null);
}

// ───────────────────────── governance ─────────────────────────

type GovAction = "submit" | "approve" | "reject" | "activate" | "rollback";
interface SubmitResult { stage: string; passed: boolean; validation: Validation; screening: Screening; tests?: TestRun }

/** Lifecycle of one version: where it is in the pipeline, the allowed next steps, and its validation/screening/test report. */
export function GovernanceSection({ data, onChanged }: { data: SkillDetail; onChanged: (msg: string) => Promise<void> }) {
  const { t } = useT();
  const [version, setVersion] = useState(data.history[0]?.version ?? 0);
  useEffect(() => { setVersion(data.history[0]?.version ?? 0); }, [data.history]);
  const { data: v, error, reload } = useVersion(data.meta.key, version);
  const [action, setAction] = useState<GovAction | null>(null);
  const [ack, setAck] = useState(false);
  const [result, setResult] = useState<SubmitResult | null>(null);
  if (!data.history.length) return <Card className="p-5 text-sm text-fg-3">{t("adm.sk.det.noVersion")}</Card>;
  if (error) return <ErrorState error={error} onRetry={reload} />;

  const stage = v?.stage ?? data.history.find((h) => h.version === version)?.stage ?? "draft";
  const needsAck = v?.report?.screening?.verdict === "review";
  const idx = PIPELINE.indexOf(stage as (typeof PIPELINE)[number]);
  const can = (a: GovAction) => !data.readOnly && ({
    submit: stage === "draft", approve: stage === "review", reject: stage === "draft" || stage === "review" || stage === "approved",
    activate: stage === "approved", rollback: stage === "superseded",
  })[a];

  return (
    <div className="space-y-4" data-testid="skill-governance">
      <Card>
        <CardHeader title={t("adm.sk.gov.title")} description={t("adm.sk.gov.desc")} actions={<VersionPicker data={data} value={version} onChange={(x) => { setVersion(x); setResult(null); }} />} />
        <div className="space-y-5 px-5 pb-5">
          <ol className="flex flex-wrap items-center gap-1.5" aria-label={t("adm.sk.gov.pipeline")} data-testid="gov-pipeline">
            {PIPELINE.map((p, i) => (
              <li key={p} className="flex items-center gap-1.5">
                <span aria-current={p === stage ? "step" : undefined} className={cx("rounded-full border px-2.5 py-1 text-[12px] font-medium",
                  p === stage ? "border-accent bg-accent text-white" : idx > i ? "border-success/40 bg-success-soft text-success" : "border-border text-fg-3")}>{t(`adm.sk.stage.${p}`)}</span>
                {i < PIPELINE.length - 1 && <span className="text-fg-3 rtl:rotate-180" aria-hidden>›</span>}
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] text-fg-3">{t("adm.sk.gov.current", { v: version })}</span>
            <StageBadge stage={stage} testId="governance-stage" />
            {(stage === "superseded" || stage === "rejected" || stage === "deprecated") && <span className="text-[12.5px] text-fg-3">{t(`adm.sk.gov.hint.${stage}`)}</span>}
          </div>
          {data.readOnly ? <Alert tone="info">{t("adm.sk.det.builtinReadOnly")}</Alert> : (
            <div className="flex flex-wrap gap-2">
              {can("submit") && <Button icon={<Send className="size-4" />} onClick={() => setAction("submit")} data-testid="gov-submit">{t("adm.sk.gov.submit")}</Button>}
              {can("approve") && <Button variant="success" icon={<Check className="size-4" />} onClick={() => { setAck(false); setAction("approve"); }} data-testid="gov-approve">{t("adm.sk.gov.approve")}</Button>}
              {can("activate") && <Button variant="success" icon={<ShieldCheck className="size-4" />} onClick={() => setAction("activate")} data-testid="gov-activate">{t("adm.sk.gov.activate")}</Button>}
              {can("rollback") && <Button variant="outline" onClick={() => setAction("rollback")} data-testid="gov-rollback">{t("adm.sk.ver.rollback")}</Button>}
              {can("reject") && <Button variant="outline" icon={<X className="size-4" />} onClick={() => setAction("reject")} data-testid="gov-reject">{t("adm.sk.gov.reject")}</Button>}
              {!(["submit", "approve", "activate", "rollback", "reject"] as GovAction[]).some(can) && <p className="text-[13px] text-fg-3">{t("adm.sk.gov.noActions")}</p>}
            </div>
          )}
          {result && (
            <Alert tone={result.passed ? "success" : "danger"} title={result.passed ? t("adm.sk.gov.submitPassed") : t("adm.sk.gov.submitFailed")}>
              {result.passed ? t("adm.sk.gov.submitPassedBody") : t("adm.sk.gov.submitFailedBody")}
            </Alert>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader title={t("adm.sk.gov.report")} description={t("adm.sk.gov.reportDesc")} />
        <div className="px-5 pb-5">
          {result ? <ReportView report={{ validation: result.validation, screening: result.screening, tests: result.tests ?? null }} />
            : !v ? <Skeleton className="h-24" /> : <ReportView report={v.report ?? {}} />}
          {v?.report?.approval && <p className="mt-3 text-[12.5px] text-fg-3">{t("adm.sk.gov.approvedBy", { who: v.report.approval.by })}{v.report.approval.acknowledgedFindings ? ` · ${t("adm.sk.gov.ackd")}` : ""}</p>}
        </div>
      </Card>

      <ReasonDialog open={!!action} onClose={() => setAction(null)} tone={action === "reject" || action === "rollback" ? "danger" : action === "approve" || action === "activate" ? "success" : "primary"}
        title={action ? t(`adm.sk.gov.title.${action}`, { name: data.meta.name, v: version }) : ""} description={action ? t(`adm.sk.gov.body.${action}`) : undefined}
        confirmLabel={action ? t(action === "rollback" ? "adm.sk.ver.rollback" : `adm.sk.gov.${action}`) : ""}
        confirmDisabled={action === "approve" && needsAck && !ack}
        onConfirm={async (reason) => {
          const r = await skillsApi<SubmitResult>(`/${data.meta.key}/governance`, "POST", { action, version, reason, ...(action === "approve" && needsAck ? { acknowledgeFindings: true } : {}) });
          const done = action!;
          setAction(null);
          if (done === "submit") setResult(r);
          await reload();
          await onChanged(done === "submit" ? (r.passed ? t("adm.sk.gov.submitPassed") : t("adm.sk.gov.submitFailed")) : t(`adm.sk.gov.done.${done}`, { v: version }));
        }}>
        {action === "approve" && needsAck && (
          <div className="space-y-3">
            <Alert tone="warning" title={t("adm.sk.gov.findingsTitle", { n: v?.report?.screening?.findings.length ?? 0 })}>{t("adm.sk.gov.findingsBody")}</Alert>
            <label className="flex items-start gap-2 text-[13px] text-fg-2">
              <input type="checkbox" className="mt-0.5 size-4 accent-[var(--accent)]" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="ack-findings" />
              {t("adm.sk.gov.ack")}
            </label>
          </div>
        )}
        {action === "submit" && <p className="text-[13px] text-fg-3">{t("adm.sk.gov.submitNote")}</p>}
      </ReasonDialog>
    </div>
  );
}

// ───────────────────────── testing ─────────────────────────

/** Testing Center for one skill: the version's test cases and an on-demand run (billed to the platform workspace). */
export function TestingSection({ data }: { data: SkillDetail }) {
  const { t } = useT();
  const [version, setVersion] = useState(data.history[0]?.version ?? 0);
  const { data: v } = useVersion(data.meta.key, version);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<TestRun | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!data.history.length) return <Card className="p-5 text-sm text-fg-3">{t("adm.sk.det.noVersion")}</Card>;
  const go = async () => {
    setBusy(true); setErr(null); setRun(null);
    try { setRun(await api<TestRun>(`/api/admin/skills/${data.meta.key}/tests`, { body: { version } })); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="space-y-4" data-testid="skill-testing">
      <Card>
        <CardHeader title={t("adm.sk.test.title")} description={t("adm.sk.test.billingNote")}
          actions={<>
            <VersionPicker data={data} value={version} onChange={(x) => { setVersion(x); setRun(null); }} />
            <Button icon={<FlaskConical className="size-4" />} loading={busy} onClick={go} data-testid="run-tests">{t("adm.sk.test.run")}</Button>
          </>} />
        <div className="space-y-4 px-5 pb-5">
          {!v ? <Skeleton className="h-16" /> : !v.contract ? <p className="text-[13px] text-fg-3">{t("adm.sk.test.notExecutable")}</p> : (
            <div>
              <p className="mb-2 text-[13px] font-semibold text-fg">{t("adm.sk.test.cases", { n: v.contract.tests.length })}</p>
              {!v.contract.tests.length ? <Alert tone="warning">{t("adm.sk.test.noCases")}</Alert> : (
                <ul className="space-y-2">{v.contract.tests.map((tc, i) => (
                  <li key={i} className="rounded-xl border border-border p-3"><p className="mb-1 text-[13px] font-medium text-fg">{tc.name}</p><Json value={tc.input} className="max-h-40" /></li>
                ))}</ul>
              )}
            </div>
          )}
          {err && <Alert tone="danger">{err}</Alert>}
          {run && <TestResultsTable run={run} />}
          {v?.report?.tests && !run && <div><p className="mb-2 text-[13px] font-semibold text-fg">{t("adm.sk.test.lastRecorded")}</p><TestResultsTable run={v.report.tests} /></div>}
        </div>
      </Card>
    </div>
  );
}

// ───────────────────────── resources ─────────────────────────

const KINDS = ["template", "reference", "example", "schema", "asset"] as const;
const TEXT_EXT: Record<string, string> = { md: "text/markdown", markdown: "text/markdown", txt: "text/plain", json: "application/json", csv: "text/csv", yaml: "text/yaml", yml: "text/yaml", html: "text/html", xml: "application/xml" };

/** L3 resources of a version: list, view, and — on drafts — upload/replace and delete. */
export function ResourcesSection({ data }: { data: SkillDetail }) {
  const { t } = useT();
  const [version, setVersion] = useState(data.history[0]?.version ?? 0);
  const { data: v, reload } = useVersion(data.meta.key, version);
  const [viewing, setViewing] = useState<{ path: string; mediaType: string; text: string | null; base64: string | null } | null>(null);
  const [viewErr, setViewErr] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [path, setPath] = useState("");
  const [kind, setKind] = useState<string>("reference");
  const [removing, setRemoving] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  if (!data.history.length) return <Card className="p-5 text-sm text-fg-3">{t("adm.sk.det.noVersion")}</Card>;
  const editable = !data.readOnly && v?.stage === "draft";

  const open = async (p: string) => {
    setViewErr(null);
    try { setViewing(await api(`/api/admin/skills/${data.meta.key}/resources?version=${version}&path=${encodeURIComponent(p)}`)); } catch (e) { setViewErr((e as Error).message); }
  };

  return (
    <div className="space-y-4" data-testid="skill-resources">
      <Card>
        <CardHeader title={t("adm.sk.res.title")} description={t("adm.sk.res.desc")}
          actions={<>
            <VersionPicker data={data} value={version} onChange={setVersion} />
            {editable && <Button size="sm" icon={<Upload className="size-4" />} onClick={() => { setFile(null); setPath(""); setUploading(true); }}>{t("adm.sk.res.upload")}</Button>}
          </>} />
        {!editable && v && !data.readOnly && <p className="px-5 pb-3 text-[12.5px] text-fg-3">{t("adm.sk.res.draftOnly")}</p>}
        {viewErr && <div className="px-5 pb-3"><Alert tone="danger">{viewErr}</Alert></div>}
        {!v ? <div className="p-5"><Skeleton className="h-16" /></div> : !v.resources.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.res.empty")}</p> : (
          <Table>
            <thead><tr><Th>{t("adm.sk.res.path")}</Th><Th>{t("adm.sk.res.kind")}</Th><Th>{t("adm.sk.res.type")}</Th><Th>{t("adm.sk.res.size")}</Th><Th /></tr></thead>
            <tbody>{v.resources.map((r) => (
              <tr key={r.path} data-testid="resource-row">
                <Td><Mono className="text-fg">{r.path}</Mono><Mono className="block text-[11px] text-fg-3">{r.sha256.slice(0, 16)}</Mono></Td>
                <Td><Badge>{t(`adm.sk.res.kind.${r.kind}`)}</Badge></Td>
                <Td className="text-[12.5px]"><Mono>{r.mediaType}</Mono></Td>
                <Td className="tabular-nums text-[12.5px]">{formatBytes(r.sizeBytes)}</Td>
                <Td className="whitespace-nowrap text-end">
                  <Button size="sm" variant="ghost" icon={<FileText className="size-4" />} onClick={() => open(r.path)}>{t("adm.sk.ver.view")}</Button>
                  {editable && <Button size="icon" variant="ghost" aria-label={t("adm.sk.res.deleteNamed", { path: r.path })} onClick={() => setRemoving(r.path)}><Trash2 className="size-4" /></Button>}
                </Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </Card>

      <Dialog open={!!viewing} onClose={() => setViewing(null)} size="xl" title={viewing?.path ?? ""} description={viewing?.mediaType}>
        {viewing && (viewing.text !== null ? <Json value={viewing.text} className="max-h-[60vh]" /> : (
          <div className="space-y-3 text-[13px] text-fg-2">
            <p>{t("adm.sk.res.binary")}</p>
            {viewing.base64 && <a className="font-medium text-accent hover:underline" download={viewing.path.split("/").pop()} href={`data:${viewing.mediaType};base64,${viewing.base64}`}>{t("adm.sk.res.download")}</a>}
          </div>
        ))}
      </Dialog>

      <ReasonDialog open={uploading} onClose={() => setUploading(false)} title={t("adm.sk.res.uploadTitle", { v: version })} description={t("adm.sk.res.uploadDesc")}
        confirmLabel={t("adm.sk.res.upload")} confirmDisabled={!file || !path.trim()}
        onConfirm={async (reason) => {
          const ext = (file!.name.split(".").pop() ?? "").toLowerCase();
          const mediaType = TEXT_EXT[ext] ?? (file!.type || "application/octet-stream");
          const isText = mediaType.startsWith("text/") || mediaType === "application/json" || mediaType === "application/xml";
          const body = isText ? { text: await file!.text() } : { base64: await readFileBase64(file!) };
          await skillsApi(`/${data.meta.key}/resources`, "PUT", { version, path: path.trim(), kind, mediaType, ...body, reason });
          setUploading(false); if (fileRef.current) fileRef.current.value = ""; await reload();
        }}>
        <Field label={t("adm.sk.res.file")} hint={t("adm.sk.res.fileHint")}>
          <input ref={fileRef} type="file" onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); if (f && !path) setPath(`${kind === "template" ? "templates" : kind === "example" ? "examples" : "references"}/${f.name.replace(/[^A-Za-z0-9._-]/g, "_")}`); }}
            className="block w-full text-[13px] text-fg-2 file:me-3 file:rounded-lg file:border file:border-border file:bg-surface-2 file:px-3 file:py-1.5 file:text-[13px] file:font-medium file:text-fg" />
        </Field>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label={t("adm.sk.res.path")} hint={t("adm.sk.res.pathHint")}><Input dir="ltr" className="font-mono" value={path} onChange={(e) => setPath(e.target.value)} maxLength={200} /></Field>
          <Field label={t("adm.sk.res.kind")}>
            <Select value={kind} onChange={(e) => setKind(e.target.value)}>{KINDS.map((k) => <option key={k} value={k}>{t(`adm.sk.res.kind.${k}`)}</option>)}</Select>
          </Field>
        </div>
      </ReasonDialog>

      <ReasonDialog open={!!removing} onClose={() => setRemoving(null)} tone="danger" title={t("adm.sk.res.deleteNamed", { path: removing ?? "" })} confirmLabel={t("adm.sk.delete")}
        onConfirm={async (reason) => { await skillsApi(`/${data.meta.key}/resources`, "DELETE", { version, path: removing, reason }); setRemoving(null); await reload(); }} />
    </div>
  );
}


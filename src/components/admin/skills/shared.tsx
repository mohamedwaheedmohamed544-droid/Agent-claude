"use client";

/** Shared pieces of the owner's Skills Intelligence Center (admin panel → Skills). */
import { useEffect, useState } from "react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Dialog, Field, Input, cx } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";

// ───────────────────────── types (mirror the admin Skills API) ─────────────────────────

export type Stage = "draft" | "validation" | "testing" | "review" | "approved" | "active" | "deprecated" | "superseded" | "rejected";

export interface SkillMeta {
  id: string; key: string; workspaceId: string | null; name: string; nameAr: string; summary: string; keywords: string[];
  domainKey: string | null; domainPath: string[]; lifecycle: Stage; enabled: boolean; executable: boolean; availability: "all" | "restricted";
  activeVersion: number | null; latestVersion: number; classification: string; requiredClearance?: string; requiredTools: string[]; dependsOn: string[];
  source: { kind: string; author?: string; origin?: string; license?: string; ref?: string }; builtin: boolean; createdAt: string; updatedAt: string;
}

export interface ContractField {
  key: string; label: string; description?: string; type: string; required?: boolean; minItems?: number; options?: string[];
  itemFields?: Array<{ key: string; label: string; type: string; required?: boolean }>;
}
export interface Contract {
  inputs: ContractField[]; outputs: ContractField[]; procedure: string; requiredTools: string[]; requiredClearance: string;
  tests: Array<{ name: string; input: Record<string, unknown> }>;
}
export interface SkillContent {
  name: string; nameAr: string; summary: string; description: string; keywords: string[]; domainKey: string | null; instructions: string;
  methodology: string; examples: Array<{ title: string; input: string; output: string }>; evaluationCriteria: string[]; requiredTools: string[];
  dependencies: Array<{ key: string; required: boolean; minVersion?: number }>; requiredCapabilities: string[]; requiredClearance: string;
  outputFormat: string; references: Array<{ title: string; url?: string; resource?: string }>; i18n: Record<string, unknown>; classification: string;
}
export interface Resource { path: string; kind: string; mediaType: string; sizeBytes: number; sha256: string }
export interface VersionDetail {
  id: string; key: string; version: number; stage: Stage; content: SkillContent; contract: Contract | null; contentHash: string;
  changeNote: string | null; createdAt: string; publishedAt: string | null; resources: Resource[];
}

export interface Finding { severity: "block" | "warn"; code: string; message: string; location: string }
export interface Screening { verdict: "pass" | "review" | "reject"; findings: Finding[]; screenedAt?: string }
export interface Validation { ok: boolean; issues: Array<{ field: string; message: string }> }
export interface TestRun { executable: boolean; passed: boolean; results: Array<{ name: string; status: string; issues: unknown[]; costUsd?: number }>; error?: string }
/** The stored report of a version (validation jsonb): schema result, screening, tests, approval. */
export interface VersionReport extends Partial<Validation> { screening?: Screening | null; tests?: TestRun | null; approval?: { by: string; at: string; acknowledgedFindings: boolean } }

export interface Duplicate { key: string; scope: "global" | "workspace"; kind: "identical" | "same_key" | "similar"; similarity: number }
export interface IntakeResult {
  status: "drafted" | "rejected" | "duplicate"; key: string; version: number | null; generationId?: string;
  report: { schema: Validation; screening: Screening | null; duplicates: Duplicate[]; notes: Finding[] };
}

export interface DomainNode {
  id: string; key: string; parentKey: string | null; name: string; nameAr: string; description: string; sort: number;
  enabled: boolean; builtin: boolean; skillCount: number; children: DomainNode[];
}

export interface Usage {
  key: string; runs: number; succeeded: number; failed: number; invalid: number; blocked: number; retries: number; avgMs: number | null;
  inputTokens: number; outputTokens: number; costUsd: number; workspaces: number; agents: number; successRate: number | null;
}

export interface Rule { id: string; skillKey: string; workspaceId: string | null; targetKind: string; targetKey: string | null; effect: string; createdBy: string; createdAt: string }

export const STAGES: Stage[] = ["draft", "validation", "testing", "review", "approved", "active", "deprecated", "superseded", "rejected"];
export const LIFECYCLES: Stage[] = ["draft", "validation", "testing", "review", "approved", "active", "deprecated"];

// ───────────────────────── formatting ─────────────────────────

/** US dollars with enough precision for per-run model costs. */
export function useUsd() {
  const { locale } = useT();
  return (n: number | null | undefined) => new Intl.NumberFormat(locale === "ar" ? "ar" : "en", {
    style: "currency", currency: "USD", maximumFractionDigits: !n ? 2 : n < 0.01 ? 4 : n < 10 ? 2 : 0,
  }).format(Number(n ?? 0));
}
export function useNum() {
  const { locale } = useT();
  return (n: number | null | undefined) => (n === null || n === undefined ? "—" : new Intl.NumberFormat(locale === "ar" ? "ar" : "en").format(n));
}
export const pct = (n: number | null | undefined) => (n === null || n === undefined ? "—" : `${n}%`);

/** The skill's display name in the panel language. */
export function useSkillName() {
  const { locale } = useT();
  return (s: { name: string; nameAr?: string | null }) => (locale === "ar" && s.nameAr ? s.nameAr : s.name);
}

export function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error ?? new Error("Could not read the file"));
    r.readAsDataURL(file);
  });
}

// ───────────────────────── badges ─────────────────────────

const STAGE_TONE: Record<string, "neutral" | "info" | "warning" | "accent" | "success" | "danger"> = {
  draft: "neutral", validation: "info", testing: "info", review: "warning", approved: "accent", active: "success",
  deprecated: "neutral", superseded: "neutral", rejected: "danger",
};

export function StageBadge({ stage, testId }: { stage: string; testId?: string }) {
  const { t } = useT();
  return (
    <span data-testid={testId} data-stage={stage} className="inline-flex">
      <Badge tone={STAGE_TONE[stage] ?? "neutral"} dot>{t(`adm.sk.stage.${stage}`)}</Badge>
    </span>
  );
}

export function EnabledBadge({ enabled }: { enabled: boolean }) {
  const { t } = useT();
  return <Badge tone={enabled ? "success" : "danger"}>{enabled ? t("adm.sk.enabled") : t("adm.sk.disabled")}</Badge>;
}

const VERDICT_TONE = { pass: "success", review: "warning", reject: "danger" } as const;
export function VerdictBadge({ verdict }: { verdict: string | null | undefined }) {
  const { t } = useT();
  if (!verdict) return <span className="text-fg-3">—</span>;
  return <Badge tone={VERDICT_TONE[verdict as keyof typeof VERDICT_TONE] ?? "neutral"}>{t(`adm.sk.verdict.${verdict}`)}</Badge>;
}

// ───────────────────────── reason dialog ─────────────────────────

/**
 * Every change in the Skills center is recorded with a reason (≥ 3 characters). The dialog asks for it, runs the
 * action and shows the server's error in place.
 */
export function ReasonDialog({ open, title, description, confirmLabel, tone = "primary", onClose, onConfirm, children, confirmDisabled, size }: {
  open: boolean; title: React.ReactNode; description?: React.ReactNode; confirmLabel: React.ReactNode; tone?: "primary" | "danger" | "success";
  onClose: () => void; onConfirm: (reason: string) => Promise<void>; children?: React.ReactNode; confirmDisabled?: boolean; size?: "sm" | "md" | "lg" | "xl";
}) {
  const { t } = useT();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (open) { setReason(""); setErr(null); setBusy(false); } }, [open]);
  const run = async () => {
    setBusy(true); setErr(null);
    try { await onConfirm(reason.trim()); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onClose={onClose} title={title} description={description} size={size}
      footer={<>
        <Button variant="ghost" onClick={onClose}>{t("adm.sk.cancel")}</Button>
        <Button variant={tone} loading={busy} disabled={reason.trim().length < 3 || confirmDisabled} onClick={run} data-testid="reason-confirm">{confirmLabel}</Button>
      </>}>
      <div className="space-y-4">
        {children}
        <Field label={t("adm.sk.reason")} hint={t("adm.sk.reasonHint")}>
          <Input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} onKeyDown={(e) => { if (e.key === "Enter" && reason.trim().length >= 3 && !confirmDisabled && !busy) void run(); }} />
        </Field>
        {err && <Alert tone="danger">{err}</Alert>}
      </div>
    </Dialog>
  );
}

/** Inline reason field for forms. */
export function ReasonField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useT();
  return (
    <Field label={t("adm.sk.reason")} hint={t("adm.sk.reasonHint")}>
      <Input value={value} onChange={(e) => onChange(e.target.value)} maxLength={1000} />
    </Field>
  );
}

// ───────────────────────── reports ─────────────────────────

export function FindingsList({ findings }: { findings: Finding[] }) {
  const { t } = useT();
  if (!findings.length) return <p className="text-[13px] text-fg-3">{t("adm.sk.noFindings")}</p>;
  return (
    <ul className="space-y-1.5" data-testid="screening-findings">
      {findings.map((f, i) => (
        <li key={i} className="flex flex-wrap items-start gap-2 text-[13px]">
          <Badge tone={f.severity === "block" ? "danger" : "warning"}>{t(`adm.sk.severity.${f.severity}`)}</Badge>
          <span className="min-w-0 flex-1 text-fg-2">{f.message} <bdi className="font-mono text-[11.5px] text-fg-3">{f.location}</bdi></span>
        </li>
      ))}
    </ul>
  );
}

export function IssuesList({ issues }: { issues: Array<{ field: string; message: string }> }) {
  return (
    <ul className="space-y-1 text-[13px]">
      {issues.map((i, n) => <li key={n} className="text-danger"><bdi className="font-mono text-[12px]">{i.field}</bdi>: {i.message}</li>)}
    </ul>
  );
}

export function TestResultsTable({ run }: { run: TestRun }) {
  const { t } = useT();
  const usd = useUsd();
  if (!run.executable) return <p className="text-[13px] text-fg-3">{t("adm.sk.test.notExecutable")}</p>;
  return (
    <div className="space-y-2" data-testid="test-results">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <Badge tone={run.passed ? "success" : "danger"}>{run.passed ? t("adm.sk.test.passed") : t("adm.sk.test.failed")}</Badge>
        {run.error && <span className="text-danger">{run.error}</span>}
      </div>
      {run.results.length > 0 && (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {run.results.map((r, i) => (
            <li key={i} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-[13px]" data-testid="test-result">
              <span className="min-w-0">
                <span className="block font-medium text-fg">{r.name}</span>
                {r.issues?.length > 0 && <span className="block text-[12px] text-danger">{r.issues.map((x) => (typeof x === "string" ? x : `${(x as { field?: string }).field ?? ""} ${(x as { message?: string }).message ?? JSON.stringify(x)}`)).join("; ")}</span>}
              </span>
              <span className="flex items-center gap-2">
                {r.costUsd !== undefined && <span className="text-[12px] tabular-nums text-fg-3">{usd(r.costUsd)}</span>}
                <StageLikeStatus status={r.status} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function StageLikeStatus({ status }: { status: string }) {
  const { t } = useT();
  const tone = status === "succeeded" ? "success" : status === "invalid" || status === "failed" || status === "blocked" ? "danger" : "neutral";
  const k = `adm.sk.run.${status}`;
  const label = t(k);
  return <Badge tone={tone}>{label === k ? status : label}</Badge>;
}
export { StageLikeStatus as RunStatusBadge };

/** Validation, screening and test sections of a version report (stored or returned by a submit). */
export function ReportView({ report }: { report: VersionReport & { validation?: Validation } }) {
  const { t } = useT();
  const validation: Validation | null = report.validation ?? (report.ok !== undefined ? { ok: report.ok, issues: report.issues ?? [] } : null);
  const has = validation || report.screening || report.tests;
  if (!has) return <p className="text-[13px] text-fg-3">{t("adm.sk.report.none")}</p>;
  return (
    <div className="grid gap-4 md:grid-cols-3" data-testid="version-report">
      <section className="space-y-2">
        <h4 className="text-[13px] font-semibold text-fg">{t("adm.sk.report.validation")}</h4>
        {!validation ? <p className="text-[13px] text-fg-3">—</p> : validation.ok
          ? <Badge tone="success">{t("adm.sk.report.valid")}</Badge>
          : <><Badge tone="danger">{t("adm.sk.report.invalid")}</Badge><IssuesList issues={validation.issues} /></>}
      </section>
      <section className="space-y-2">
        <h4 className="flex items-center gap-2 text-[13px] font-semibold text-fg">{t("adm.sk.report.screening")} {report.screening && <VerdictBadge verdict={report.screening.verdict} />}</h4>
        {report.screening ? <FindingsList findings={report.screening.findings} /> : <p className="text-[13px] text-fg-3">—</p>}
      </section>
      <section className="space-y-2">
        <h4 className="text-[13px] font-semibold text-fg">{t("adm.sk.report.tests")}</h4>
        {report.tests ? <TestResultsTable run={report.tests} /> : <p className="text-[13px] text-fg-3">—</p>}
      </section>
    </div>
  );
}

/** Result of an import, acquisition or generation: status, duplicates, schema issues, findings and parser notes. */
export function IntakeReportView({ result }: { result: IntakeResult }) {
  const { t } = useT();
  const tone = result.status === "drafted" ? "success" : result.status === "duplicate" ? "warning" : "danger";
  const r = result.report;
  return (
    <div className="space-y-3 rounded-xl border border-border p-4" data-testid="intake-result" data-status={result.status}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge tone={tone}>{t(`adm.sk.intake.${result.status}`)}</Badge>
        <bdi className="font-mono text-[12.5px] text-fg">{result.key}</bdi>
        {result.version && <span className="text-fg-3">v{result.version}</span>}
        {result.status === "drafted" && <a className="text-[13px] font-medium text-accent hover:underline" href={`/admin-panel/skills/${encodeURIComponent(result.key)}`}>{t("adm.sk.intake.open")}</a>}
      </div>
      {r.duplicates?.length > 0 && (
        <div>
          <p className="mb-1 text-[13px] font-medium text-fg">{t("adm.sk.intake.duplicates")}</p>
          <ul className="space-y-1 text-[13px]">
            {r.duplicates.map((d, i) => (
              <li key={i} className="flex flex-wrap items-center gap-2">
                <bdi className="font-mono text-[12.5px]">{d.key}</bdi>
                <Badge tone={d.kind === "similar" ? "warning" : "danger"}>{t(`adm.sk.dup.${d.kind}`)}</Badge>
                <span className="text-fg-3">{t(`adm.sk.scope.${d.scope}`)} · {Math.round(d.similarity * 100)}%</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.schema && !r.schema.ok && <div><p className="mb-1 text-[13px] font-medium text-fg">{t("adm.sk.report.validation")}</p><IssuesList issues={r.schema.issues} /></div>}
      {r.screening && (
        <div>
          <p className="mb-1 flex items-center gap-2 text-[13px] font-medium text-fg">{t("adm.sk.report.screening")} <VerdictBadge verdict={r.screening.verdict} /></p>
          <FindingsList findings={r.screening.findings} />
        </div>
      )}
      {r.notes?.length > 0 && <div><p className="mb-1 text-[13px] font-medium text-fg">{t("adm.sk.intake.notes")}</p><FindingsList findings={r.notes} /></div>}
    </div>
  );
}

// ───────────────────────── domains ─────────────────────────

export function useDomains() {
  return useApi<{ domains: DomainNode[] }>("/api/admin/skills/domains");
}

export function flattenDomains(nodes: DomainNode[], depth = 0): Array<DomainNode & { depth: number }> {
  return nodes.flatMap((n) => [{ ...n, depth }, ...flattenDomains(n.children ?? [], depth + 1)]);
}

/** <option>s for a domain picker, indented by depth. */
export function DomainOptions({ nodes }: { nodes: DomainNode[] }) {
  const { locale } = useT();
  return <>{flattenDomains(nodes).map((d) => <option key={d.key} value={d.key}>{`${"  ".repeat(d.depth)}${d.depth ? "↳ " : ""}${locale === "ar" ? d.nameAr : d.name}`}</option>)}</>;
}

// ───────────────────────── misc ─────────────────────────

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const { t } = useT();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-fg-3">
      <span data-testid="pager-total">{t("adm.sk.total", { n: total })}</span>
      <div className="flex items-center gap-2">
        <span className="text-[12.5px]">{t("adm.sk.pageOf", { page, pages })}</span>
        <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onPage(page - 1)}>{t("adm.cust.prev")}</Button>
        <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => onPage(page + 1)}>{t("adm.cust.next")}</Button>
      </div>
    </div>
  );
}

export function Mono({ children, className }: { children: React.ReactNode; className?: string }) {
  return <bdi className={cx("font-mono text-[12.5px]", className)}>{children}</bdi>;
}

export function Json({ value, className }: { value: unknown; className?: string }) {
  return <pre dir="ltr" className={cx("max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-3 text-start font-mono text-[12px] text-fg-2", className)}>{typeof value === "string" ? value : JSON.stringify(value, null, 2)}</pre>;
}

/** Workspace picker backed by the settings endpoint's name search (owner panel only). */
export function WorkspacePicker({ value, onChange, label, allowNone, noneLabel }: {
  value: string | null; onChange: (id: string | null, name?: string) => void; label: React.ReactNode; allowNone?: boolean; noneLabel?: string;
}) {
  const { t } = useT();
  const [input, setInput] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => { const id = setTimeout(() => setQ(input.trim()), 250); return () => clearTimeout(id); }, [input]);
  const { data } = useApi<{ workspaces: Array<{ id: string; name: string; createdAt: string }> }>(`/api/admin/skills/settings?q=${encodeURIComponent(q)}`);
  const list = data?.workspaces ?? [];
  return (
    <div className="space-y-2">
      <Field label={label}>
        <Input value={input} onChange={(e) => setInput(e.target.value)} placeholder={t("adm.sk.ws.search")} aria-label={t("adm.sk.ws.search")} />
      </Field>
      <div role="listbox" aria-label={typeof label === "string" ? label : t("adm.sk.ws.search")} className="max-h-56 overflow-y-auto rounded-xl border border-border" data-testid="workspace-options">
        {allowNone && (
          <button type="button" role="option" aria-selected={value === null} onClick={() => onChange(null)}
            className={cx("block w-full px-3 py-2 text-start text-[13px]", value === null ? "bg-accent-soft text-accent-text" : "hover:bg-surface-2")}>{noneLabel ?? t("adm.sk.ws.none")}</button>
        )}
        {list.map((w) => (
          <button key={w.id} type="button" role="option" aria-selected={value === w.id} onClick={() => onChange(w.id, w.name)}
            className={cx("flex w-full items-center justify-between gap-2 px-3 py-2 text-start text-[13px]", value === w.id ? "bg-accent-soft text-accent-text" : "hover:bg-surface-2")}>
            <bdi className="truncate">{w.name}</bdi><Mono className="shrink-0 text-fg-3">{w.id.slice(0, 8)}</Mono>
          </button>
        ))}
        {data && !list.length && <p className="px-3 py-2 text-[13px] text-fg-3">{t("adm.sk.ws.empty")}</p>}
      </div>
    </div>
  );
}

/** Posts an admin Skills change; thin wrapper so every caller passes the reason the same way. */
export function skillsApi<T = unknown>(path: string, method: string, body: Record<string, unknown>) {
  return api<T>(`/api/admin/skills${path}`, { method, body });
}

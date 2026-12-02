"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { Download, FileUp, Plus, Sparkles, Wand2 } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, Field, Input, Select, Skeleton, Switch, Table, Td, Textarea, Th } from "@/components/ui";
import { ApiError, api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { useDate } from "../audit-table";
import { DomainOptions, IntakeReportView, Mono, ReasonDialog, ReasonField, VerdictBadge, readFileBase64, skillsApi, useDomains, useUsd, type IntakeResult } from "./shared";
import type { SkillTab } from "./skills-center";

export interface ImportRow { id: string; sourceType: string; sourceRef: string; license: string | null; status: string; skillKey: string | null; version: number | null; verdict: string | null; duplicates: number; createdBy: string; createdAt: string }
export interface GenerationRow { id: string; brief: string; status: string; skillKey: string | null; version: number | null; model: string | null; inputTokens: number; outputTokens: number; costUsd: number; verdict: string | null; createdBy: string; createdAt: string }
interface Source { id: string; label: string; urlPrefix: string; license: string | null; enabled: boolean; createdBy: string; createdAt: string }
interface Recommendation { id: string; kind: string; skillKey: string | null; title: string; evidence: { terms?: string[]; signals?: number; workspaces?: number; avgBestScore?: number; lastSeen?: string }; status: string; updatedAt: string }
export interface FactoryState { imports: ImportRow[]; generations: GenerationRow[]; sources: Source[]; recommendations: Recommendation[]; gapRuns: Array<{ ranAt: string; workspaces: number; signals: number; clusters: number }> }

const MAX_IMPORT_BYTES = 3 * 1024 * 1024;
const STATUS_TONE: Record<string, "success" | "warning" | "danger" | "neutral" | "info"> = { drafted: "success", duplicate: "warning", rejected: "danger", failed: "danger", proposed: "warning", accepted: "success", dismissed: "neutral" };

/** Skills Factory: import packages, generate with AI, acquire from approved sources, and act on gap recommendations. */
export function FactoryTab({ onNavigate }: { onNavigate: (tab: SkillTab) => void }) {
  const { t } = useT();
  const fmt = useDate();
  const usd = useUsd();
  const { data, error, reload } = useApi<FactoryState>("/api/admin/skills/factory");
  const { data: domains } = useDomains();

  // Import
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [asNewVersionOf, setAsNewVersionOf] = useState("");
  const [allowSimilar, setAllowSimilar] = useState(false);
  const [bundle, setBundle] = useState(false);
  const [bundleLicense, setBundleLicense] = useState("");
  const [bundleResult, setBundleResult] = useState<BundleResult | null>(null);
  const [importDomain, setImportDomain] = useState("");
  const [importReason, setImportReason] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const [importErr, setImportErr] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<IntakeResult | null>(null);
  // Generate
  const [brief, setBrief] = useState("");
  const [genDomain, setGenDomain] = useState("");
  const [genSimilar, setGenSimilar] = useState(false);
  const [genReason, setGenReason] = useState("");
  const [genBusy, setGenBusy] = useState(false);
  const [genErr, setGenErr] = useState<{ code: string; message: string } | null>(null);
  const [genResult, setGenResult] = useState<IntakeResult | null>(null);
  // Acquire
  const [url, setUrl] = useState("");
  const [acqReason, setAcqReason] = useState("");
  const [acqBusy, setAcqBusy] = useState(false);
  const [acqErr, setAcqErr] = useState<string | null>(null);
  const [acqResult, setAcqResult] = useState<IntakeResult | null>(null);
  // Sources & recommendations
  const [addingSource, setAddingSource] = useState(false);
  const [src, setSrc] = useState({ label: "", urlPrefix: "", license: "" });
  const [toggling, setToggling] = useState<Source | null>(null);
  const [recAction, setRecAction] = useState<{ rec: Recommendation; action: "accept" | "dismiss" | "generate" } | null>(null);
  const [recResult, setRecResult] = useState<IntakeResult | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeMsg, setAnalyzeMsg] = useState<{ tone: "success" | "danger" | "info"; text: string } | null>(null);

  const doImport = async (e: React.FormEvent) => {
    e.preventDefault(); setImportErr(null); setImportResult(null); setBundleResult(null);
    if (!file) { setImportErr(t("adm.sk.fac.chooseFile")); return; }
    if (file.size > MAX_IMPORT_BYTES) { setImportErr(t("adm.sk.fac.tooLarge")); return; }
    setImportBusy(true);
    try {
      const base64 = await readFileBase64(file);
      if (bundle) {
        const r = await api<BundleResult>("/api/admin/skills/import-bundle", { body: {
          filename: file.name, base64, reason: importReason.trim(), ...(allowSimilar ? { allowSimilar: true } : {}),
          ...(bundleLicense.trim().length >= 3 ? { license: bundleLicense.trim() } : {}),
        } });
        setBundleResult(r);
        setFile(null); if (fileRef.current) fileRef.current.value = ""; setImportReason("");
        await reload();
        return;
      }
      const r = await api<IntakeResult>("/api/admin/skills/import", { body: {
        filename: file.name, base64, reason: importReason.trim(), ...(asNewVersionOf.trim() ? { asNewVersionOf: asNewVersionOf.trim() } : {}),
        ...(allowSimilar ? { allowSimilar: true } : {}), ...(importDomain ? { domainKey: importDomain } : {}),
      } });
      setImportResult(r);
      if (r.status === "drafted") { setFile(null); if (fileRef.current) fileRef.current.value = ""; setImportReason(""); }
      await reload();
    } catch (x) { setImportErr((x as Error).message); } finally { setImportBusy(false); }
  };
  const doGenerate = async (e: React.FormEvent) => {
    e.preventDefault(); setGenErr(null); setGenResult(null); setGenBusy(true);
    try {
      const r = await api<IntakeResult>("/api/admin/skills/generate", { body: { brief: brief.trim(), reason: genReason.trim(), ...(genDomain ? { domainKey: genDomain } : {}), ...(genSimilar ? { allowSimilar: true } : {}) } });
      setGenResult(r);
      if (r.status === "drafted") { setBrief(""); setGenReason(""); }
      await reload();
    } catch (x) { setGenErr({ code: x instanceof ApiError ? x.code : "error", message: (x as Error).message }); } finally { setGenBusy(false); }
  };
  const doAcquire = async (e: React.FormEvent) => {
    e.preventDefault(); setAcqErr(null); setAcqResult(null); setAcqBusy(true);
    try {
      const r = await api<IntakeResult>("/api/admin/skills/acquire", { body: { url: url.trim(), reason: acqReason.trim() } });
      setAcqResult(r);
      if (r.status === "drafted") { setUrl(""); setAcqReason(""); }
      await reload();
    } catch (x) { setAcqErr((x as Error).message); } finally { setAcqBusy(false); }
  };
  const analyze = async () => {
    setAnalyzing(true); setAnalyzeMsg(null);
    try {
      const r = await api<{ ran: boolean; workspaces: number; signals: number; recommendations: number }>("/api/admin/skills/recommendations", { body: { action: "analyze" } });
      setAnalyzeMsg({ tone: "info", text: t("adm.sk.fac.analyzed", { ws: r.workspaces, signals: r.signals, n: r.recommendations }) });
      await reload();
    } catch (x) { setAnalyzeMsg({ tone: "danger", text: (x as Error).message }); } finally { setAnalyzing(false); }
  };

  if (error) return <ErrorState error={error} onRetry={reload} />;

  return (
    <div className="space-y-6" data-testid="skills-factory">
      <div className="grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title={t("adm.sk.fac.import")} description={t("adm.sk.fac.importDesc")} />
          <form onSubmit={doImport} className="space-y-3 px-5 pb-5" data-testid="import-form">
            <Field label={t("adm.sk.fac.file")} hint={t("adm.sk.fac.fileHint")}>
              <input ref={fileRef} type="file" accept=".md,.markdown,.json,.zip,text/markdown,application/json,application/zip" data-testid="import-file"
                onChange={(e) => { setFile(e.target.files?.[0] ?? null); setImportResult(null); }}
                className="block w-full text-[13px] text-fg-2 file:me-3 file:rounded-lg file:border file:border-border file:bg-surface-2 file:px-3 file:py-1.5 file:text-[13px] file:font-medium file:text-fg hover:file:bg-surface-3" />
            </Field>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label={t("adm.sk.fac.asNewVersionOf")} hint={t("adm.sk.fac.asNewVersionOfHint")}>
                <Input dir="ltr" className="font-mono" value={asNewVersionOf} onChange={(e) => setAsNewVersionOf(e.target.value.toLowerCase())} maxLength={60} />
              </Field>
              <Field label={t("adm.sk.form.domain")}>
                <Select value={importDomain} onChange={(e) => setImportDomain(e.target.value)}>
                  <option value="">{t("adm.sk.fac.domainFromFile")}</option>
                  {domains && <DomainOptions nodes={domains.domains} />}
                </Select>
              </Field>
            </div>
            <div className="flex items-center justify-between gap-3 text-[13px] text-fg-2">
              <span>{t("adm.sk.fac.bundle")}</span>
              <Switch checked={bundle} onChange={(v) => { setBundle(v); setImportResult(null); setBundleResult(null); }} label={t("adm.sk.fac.bundle")} />
            </div>
            {bundle && (
              <Field label={t("adm.sk.fac.bundleLicense")} hint={t("adm.sk.fac.bundleLicenseHint")}>
                <Input value={bundleLicense} onChange={(e) => setBundleLicense(e.target.value)} maxLength={200} data-testid="bundle-license" />
              </Field>
            )}
            <div className="flex items-center justify-between gap-3 text-[13px] text-fg-2">
              <span>{t("adm.sk.fac.allowSimilar")}</span>
              <Switch checked={allowSimilar} onChange={setAllowSimilar} label={t("adm.sk.fac.allowSimilar")} />
            </div>
            <ReasonField value={importReason} onChange={setImportReason} />
            {importErr && <Alert tone="danger">{importErr}</Alert>}
            <div className="flex justify-end"><Button type="submit" loading={importBusy} disabled={!file || importReason.trim().length < 3} icon={<FileUp className="size-4" />}>{t("adm.sk.fac.importBtn")}</Button></div>
            {importResult && <IntakeReportView result={importResult} />}
            {bundleResult && <BundleResultView result={bundleResult} />}
          </form>
        </Card>

        <Card>
          <CardHeader title={t("adm.sk.fac.generate")} description={t("adm.sk.fac.generateDesc")} />
          <form onSubmit={doGenerate} className="space-y-3 px-5 pb-5" data-testid="generate-form">
            <Field label={t("adm.sk.fac.brief")} hint={t("adm.sk.fac.briefHint", { n: brief.trim().length })}>
              <Textarea rows={5} value={brief} onChange={(e) => setBrief(e.target.value)} maxLength={4000} />
            </Field>
            <Field label={t("adm.sk.form.domain")}>
              <Select value={genDomain} onChange={(e) => setGenDomain(e.target.value)}>
                <option value="">{t("adm.sk.fac.domainAuto")}</option>
                {domains && <DomainOptions nodes={domains.domains} />}
              </Select>
            </Field>
            <div className="flex items-center justify-between gap-3 text-[13px] text-fg-2">
              <span>{t("adm.sk.fac.allowSimilar")}</span>
              <Switch checked={genSimilar} onChange={setGenSimilar} label={t("adm.sk.fac.allowSimilar")} />
            </div>
            <ReasonField value={genReason} onChange={setGenReason} />
            {genErr && (genErr.code === "platform_workspace_missing"
              ? <Alert tone="warning" title={t("adm.sk.fac.noBilling")} action={<Button size="sm" variant="outline" onClick={() => onNavigate("configuration")}>{t("adm.sk.tab.configuration")}</Button>}>{t("adm.sk.fac.noBillingBody")}</Alert>
              : <Alert tone="danger">{genErr.message}</Alert>)}
            <div className="flex justify-end"><Button type="submit" loading={genBusy} disabled={brief.trim().length < 20 || genReason.trim().length < 3} icon={<Wand2 className="size-4" />}>{t("adm.sk.fac.generateBtn")}</Button></div>
            {genResult && <IntakeReportView result={genResult} />}
          </form>
        </Card>
      </div>

      <Card>
        <CardHeader title={t("adm.sk.fac.sources")} description={t("adm.sk.fac.sourcesDesc")}
          actions={<Button size="sm" variant="outline" icon={<Plus className="size-4" />} onClick={() => { setSrc({ label: "", urlPrefix: "", license: "" }); setAddingSource(true); }}>{t("adm.sk.fac.addSource")}</Button>} />
        {!data ? <div className="p-5"><Skeleton className="h-20" /></div> : (<>
          {!data.sources.length ? <p className="px-5 pb-3 text-sm text-fg-3">{t("adm.sk.fac.noSources")}</p> : (
            <Table>
              <thead><tr><Th>{t("adm.sk.fac.sourceLabel")}</Th><Th>{t("adm.sk.fac.urlPrefix")}</Th><Th>{t("adm.sk.fac.license")}</Th><Th>{t("adm.sk.col.status")}</Th></tr></thead>
              <tbody>{data.sources.map((s) => (
                <tr key={s.id} data-testid="source-row">
                  <Td className="font-medium text-fg">{s.label}</Td>
                  <Td><Mono className="break-all">{s.urlPrefix}</Mono></Td>
                  <Td className="text-[12.5px]">{s.license ?? "—"}</Td>
                  <Td><Switch checked={s.enabled} onChange={() => setToggling(s)} label={t("adm.sk.fac.sourceToggle", { name: s.label })} /></Td>
                </tr>
              ))}</tbody>
            </Table>
          )}
          <form onSubmit={doAcquire} className="grid gap-3 border-t border-border px-5 py-4 md:grid-cols-[2fr_1fr_auto] md:items-end">
            <Field label={t("adm.sk.fac.acquireUrl")} hint={t("adm.sk.fac.acquireHint")}><Input dir="ltr" type="url" value={url} onChange={(e) => setUrl(e.target.value)} maxLength={500} /></Field>
            <ReasonField value={acqReason} onChange={setAcqReason} />
            <Button type="submit" loading={acqBusy} disabled={!url.trim() || acqReason.trim().length < 3} icon={<Download className="size-4" />}>{t("adm.sk.fac.acquireBtn")}</Button>
            {acqErr && <div className="md:col-span-3"><Alert tone="danger">{acqErr}</Alert></div>}
            {acqResult && <div className="md:col-span-3"><IntakeReportView result={acqResult} /></div>}
          </form>
        </>)}
      </Card>

      <Card>
        <CardHeader title={t("adm.sk.fac.recs")} description={t("adm.sk.fac.recsDesc")}
          actions={<Button size="sm" variant="outline" loading={analyzing} icon={<Sparkles className="size-4" />} onClick={analyze}>{t("adm.sk.fac.analyze")}</Button>} />
        {analyzeMsg && <div className="px-5 pb-3"><Alert tone={analyzeMsg.tone}>{analyzeMsg.text}</Alert></div>}
        {recResult && <div className="px-5 pb-3"><IntakeReportView result={recResult} /></div>}
        {!data ? <div className="p-5"><Skeleton className="h-20" /></div> : !data.recommendations.filter((r) => r.kind === "new").length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.fac.noRecs")}</p> : (
          <Table>
            <thead><tr><Th>{t("adm.sk.fac.rec")}</Th><Th>{t("adm.sk.fac.evidence")}</Th><Th>{t("adm.sk.col.status")}</Th><Th /></tr></thead>
            <tbody>{data.recommendations.filter((r) => r.kind === "new").map((r) => (
              <tr key={r.id} data-testid="recommendation-row">
                <Td className="min-w-[14rem]">
                  <span className="block font-medium text-fg">{r.title}</span>
                  {r.evidence.terms?.length ? <span className="mt-1 flex flex-wrap gap-1">{r.evidence.terms.map((x) => <Badge key={x}>{x}</Badge>)}</span> : null}
                </Td>
                <Td className="text-[12.5px]">{t("adm.sk.fac.evidenceLine", { signals: r.evidence.signals ?? 0, ws: r.evidence.workspaces ?? 0 })}</Td>
                <Td><Badge tone={STATUS_TONE[r.status] ?? "neutral"}>{t(`adm.sk.rec.${r.status}`)}</Badge></Td>
                <Td className="whitespace-nowrap text-end">
                  {r.status === "proposed" && (<div className="flex flex-wrap justify-end gap-1.5">
                    {r.kind === "new" && <Button size="sm" variant="outline" onClick={() => setRecAction({ rec: r, action: "generate" })}>{t("adm.sk.fac.recGenerate")}</Button>}
                    <Button size="sm" variant="outline" onClick={() => setRecAction({ rec: r, action: "accept" })}>{t("adm.sk.fac.recAccept")}</Button>
                    <Button size="sm" variant="ghost" onClick={() => setRecAction({ rec: r, action: "dismiss" })}>{t("adm.sk.fac.recDismiss")}</Button>
                  </div>)}
                </Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
        {data?.gapRuns.length ? <p className="px-5 py-3 text-[12.5px] text-fg-3">{t("adm.sk.fac.lastGapRun", { when: fmt(data.gapRuns[0].ranAt), ws: data.gapRuns[0].workspaces, signals: data.gapRuns[0].signals })}</p> : null}
      </Card>

      <div className="grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title={t("adm.sk.fac.recentImports")} />
          {!data ? <div className="p-5"><Skeleton className="h-20" /></div> : <ImportsTable rows={data.imports} />}
        </Card>
        <Card>
          <CardHeader title={t("adm.sk.fac.recentGenerations")} />
          {!data ? <div className="p-5"><Skeleton className="h-20" /></div> : !data.generations.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.fac.none")}</p> : (
            <Table>
              <thead><tr><Th>{t("adm.sk.col.when")}</Th><Th>{t("adm.sk.fac.brief")}</Th><Th>{t("adm.sk.col.status")}</Th><Th>{t("adm.sk.report.screening")}</Th><Th>{t("adm.sk.col.cost")}</Th></tr></thead>
              <tbody>{data.generations.map((g) => (
                <tr key={g.id}>
                  <Td className="whitespace-nowrap text-[12.5px]">{fmt(g.createdAt)}</Td>
                  <Td className="max-w-[18rem]"><span className="line-clamp-2 text-[12.5px]">{g.brief}</span>{g.skillKey && <Link className="hover:text-accent" href={`/admin-panel/skills/${g.skillKey}`}><Mono className="text-fg-3">{g.skillKey}</Mono></Link>}</Td>
                  <Td><Badge tone={STATUS_TONE[g.status] ?? "neutral"}>{t(`adm.sk.intake.${g.status}`)}</Badge></Td>
                  <Td><VerdictBadge verdict={g.verdict} /></Td>
                  <Td className="tabular-nums text-[12.5px]">{usd(Number(g.costUsd))}</Td>
                </tr>
              ))}</tbody>
            </Table>
          )}
        </Card>
      </div>

      <ReasonDialog open={addingSource} onClose={() => setAddingSource(false)} title={t("adm.sk.fac.addSource")} description={t("adm.sk.fac.addSourceDesc")}
        confirmLabel={t("adm.sk.fac.approveSource")} confirmDisabled={!src.label.trim() || !src.urlPrefix.trim()}
        onConfirm={async (reason) => {
          await skillsApi("/sources", "POST", { label: src.label.trim(), urlPrefix: src.urlPrefix.trim(), license: src.license.trim() || null, reason });
          setAddingSource(false); await reload();
        }}>
        <Field label={t("adm.sk.fac.sourceLabel")}><Input value={src.label} onChange={(e) => setSrc({ ...src, label: e.target.value })} maxLength={120} /></Field>
        <Field label={t("adm.sk.fac.urlPrefix")} hint={t("adm.sk.fac.urlPrefixHint")}><Input dir="ltr" value={src.urlPrefix} onChange={(e) => setSrc({ ...src, urlPrefix: e.target.value })} maxLength={400} /></Field>
        <Field label={t("adm.sk.fac.license")}><Input value={src.license} onChange={(e) => setSrc({ ...src, license: e.target.value })} maxLength={200} /></Field>
      </ReasonDialog>

      <ReasonDialog open={!!toggling} onClose={() => setToggling(null)} tone={toggling?.enabled ? "danger" : "primary"}
        title={toggling ? t(toggling.enabled ? "adm.sk.fac.disableSource" : "adm.sk.fac.enableSource", { name: toggling.label }) : ""}
        confirmLabel={toggling?.enabled ? t("adm.sk.disable") : t("adm.sk.enable")}
        onConfirm={async (reason) => { await skillsApi(`/sources/${toggling!.id}`, "PATCH", { enabled: !toggling!.enabled, reason }); setToggling(null); await reload(); }} />

      <ReasonDialog open={!!recAction} onClose={() => setRecAction(null)} tone={recAction?.action === "dismiss" ? "danger" : "primary"}
        title={recAction ? t(`adm.sk.fac.recTitle.${recAction.action}`) : ""} description={recAction?.rec.title}
        confirmLabel={recAction ? t(`adm.sk.fac.rec${recAction.action[0].toUpperCase()}${recAction.action.slice(1)}`) : ""}
        onConfirm={async (reason) => {
          const r = await skillsApi<IntakeResult | { ok: true }>(`/recommendations/${recAction!.rec.id}`, "POST", { action: recAction!.action, reason });
          if ("status" in r) setRecResult(r);
          setRecAction(null); await reload();
        }} />
    </div>
  );
}

export function ImportsTable({ rows, onlyFlagged }: { rows: ImportRow[]; onlyFlagged?: boolean }) {
  const { t } = useT();
  const fmt = useDate();
  const list = onlyFlagged ? rows.filter((r) => r.status === "rejected" || r.verdict === "review" || r.verdict === "reject") : rows;
  if (!list.length) return <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.fac.none")}</p>;
  return (
    <Table>
      <thead><tr><Th>{t("adm.sk.col.when")}</Th><Th>{t("adm.sk.fac.source")}</Th><Th>{t("adm.sk.col.status")}</Th><Th>{t("adm.sk.report.screening")}</Th><Th>{t("adm.sk.fac.dups")}</Th></tr></thead>
      <tbody>{list.map((r) => (
        <tr key={r.id} data-testid="import-row" data-status={r.status}>
          <Td className="whitespace-nowrap text-[12.5px]">{fmt(r.createdAt)}</Td>
          <Td className="max-w-[16rem]">
            <Mono className="block truncate">{r.sourceRef}</Mono>
            {r.skillKey && <Link className="text-[12px] text-fg-3 hover:text-accent" href={`/admin-panel/skills/${r.skillKey}`}>{r.skillKey}{r.version ? ` · v${r.version}` : ""}</Link>}
          </Td>
          <Td><Badge tone={STATUS_TONE[r.status] ?? "neutral"}>{t(`adm.sk.intake.${r.status}`)}</Badge></Td>
          <Td><VerdictBadge verdict={r.verdict} /></Td>
          <Td className="tabular-nums">{r.duplicates}</Td>
        </tr>
      ))}</tbody>
    </Table>
  );
}

interface BundleItem { folder: string; status: "drafted" | "rejected" | "duplicate" | "failed"; key: string | null; version: number | null; findings: number; reason: string | null }
interface BundleResult { total: number; drafted: number; rejected: number; duplicate: number; failed: number; items: BundleItem[] }
const BUNDLE_TONE = { drafted: "success", duplicate: "warning", rejected: "danger", failed: "danger" } as const;

/** Per-skill outcome of a bulk import: every skill is a draft for review, or says why it was not imported. */
function BundleResultView({ result }: { result: BundleResult }) {
  const { t } = useT();
  return (
    <div className="space-y-2" data-testid="bundle-result">
      <Alert tone={result.drafted ? "success" : "warning"}>
        {t("adm.sk.fac.bundleSummary", { total: result.total, drafted: result.drafted, duplicate: result.duplicate, rejected: result.rejected + result.failed })}
      </Alert>
      <div className="max-h-80 overflow-auto rounded-lg border border-border">
        <Table>
          <thead><tr><Th>{t("adm.sk.fac.bundleSkill")}</Th><Th>{t("adm.sk.fac.bundleStatus")}</Th><Th>{t("adm.sk.fac.bundleDetail")}</Th></tr></thead>
          <tbody>
            {result.items.map((i) => (
              <tr key={i.folder} data-testid="bundle-item" data-status={i.status}>
                <Td>{i.status === "drafted" && i.key ? <Link href={`/admin-panel/skills/${i.key}`} className="text-accent hover:underline"><Mono>{i.key}</Mono></Link> : <Mono>{i.key ?? i.folder}</Mono>}</Td>
                <Td><Badge tone={BUNDLE_TONE[i.status]}>{t(`adm.sk.fac.bundle.${i.status}`)}</Badge></Td>
                <Td className="text-[12.5px] text-fg-2">{i.reason ?? (i.findings ? t("adm.sk.fac.bundleFindings", { n: i.findings }) : "—")}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </div>
  );
}

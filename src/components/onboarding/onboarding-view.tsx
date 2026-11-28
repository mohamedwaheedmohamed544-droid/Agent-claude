"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowRight, Building2, Bot, CalendarClock, CheckCircle2, Play, Plug, RefreshCcw, Sparkles } from "lucide-react";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, LoadingBlock, PageHeader } from "@/components/ui";
import type { BlueprintRecord, OnboardingState } from "@/lib/onboarding/types";
import { CompanyFields, EMPTY_QUICK, NeedsFields, companyError, needsError, type QuickDraft } from "./company-form";
import { BlueprintReview, type Impact } from "./blueprint-review";
import { useBi } from "./controls";

type State = OnboardingState & { impact: Impact | null };

/** The short company form (same questions as sign-up). Saving it prepares a new proposal immediately. */
function QuickForm({ state, onGenerated }: { state: State; onGenerated: () => void }) {
  const { t } = useT();
  const saved = state.answers as Partial<QuickDraft>;
  const [draft, setDraft] = useState<QuickDraft>({ ...EMPTY_QUICK, ...saved, help: Array.isArray(saved.help) ? saved.help : [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const k = companyError(draft) ?? needsError(draft);
    if (k) return setError(t(k));
    setBusy(true); setError(null);
    try { await api("/api/onboarding", { method: "PUT", body: { data: draft } }); onGenerated(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Card className="max-w-3xl p-5 sm:p-6">
      <h2 className="text-[18px] font-semibold text-fg">{t("onb.su.formTitle")}</h2>
      <p className="mt-1 text-[13px] text-fg-3">{t("onb.su.formBody")}</p>
      <div className="mt-6 space-y-8">
        <CompanyFields value={draft} onChange={setDraft} />
        <div className="border-t border-border pt-6"><NeedsFields value={draft} onChange={setDraft} /></div>
      </div>
      {error && <div className="mt-5"><Alert tone="danger">{error}</Alert></div>}
      {state.canManage && (
        <div className="mt-6 border-t border-border pt-4">
          <Button size="lg" onClick={save} loading={busy} icon={<Sparkles className="size-4" />}>{t("onb.su.save")}</Button>
        </div>
      )}
    </Card>
  );
}

type IntegrationEntry = { provider: string; configured: boolean; status: string };

function ConnectButton({ provider, name }: { provider: string; name: string }) {
  const { t } = useT();
  const { data } = useApi<{ integrations: IntegrationEntry[] }>("/api/integrations");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entry = data?.integrations.find((i) => i.provider === provider);
  if (entry?.status === "connected") return <Badge tone="success">{name} ✓</Badge>;
  if (entry && !entry.configured) return <p className="text-[12.5px] text-warning">{t("onb.done.notConfigured", { name })}</p>;
  const connect = async () => {
    setBusy(true); setError(null);
    try { window.location.href = (await api<{ authorizeUrl: string }>(`/api/integrations/${provider}/connect`, { body: {} })).authorizeUrl; }
    catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <div>
      <Button size="sm" onClick={connect} loading={busy || !data} icon={<Plug className="size-3.5" />}>{t("onb.done.connectNow", { name })}</Button>
      {error && <p className="mt-1 text-[12px] text-danger">{error}</p>}
    </div>
  );
}

function Done({ record, onRestart, canManage }: { record: BlueprintRecord; onRestart: () => void; canManage: boolean }) {
  const { t, locale } = useT();
  const bi = useBi();
  const r = record.report!;
  const bp = record.blueprint;
  // Prefer a workflow that needs no uploaded file, so the first run works immediately.
  const first = bp.workflows.find((w) => ["competitor_watch", "lead_pipeline", "content_calendar"].includes(w.key)) ?? bp.workflows[0];
  return (
    <div className="space-y-5">
      <Card className="p-6">
        <div className="flex items-start gap-4">
          <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-success-soft text-success"><CheckCircle2 className="size-6" /></div>
          <div className="min-w-0 flex-1">
            <h2 className="text-[20px] font-semibold text-fg">{t("onb.done.title")}</h2>
            <p className="mt-1 text-[13.5px] text-fg-2">{t("onb.done.subtitle", { n: r.agents.length, d: bp.departments.length, v: record.version })}</p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Link href="/office"><Button icon={<Building2 className="size-4" />}>{t("onb.done.office")}</Button></Link>
              <Link href="/agents"><Button variant="outline" icon={<Bot className="size-4" />}>{t("onb.done.agents")}</Button></Link>
              {canManage && <Button variant="ghost" onClick={onRestart} icon={<RefreshCcw className="size-4" />}>{t("onb.done.restart")}</Button>}
            </div>
          </div>
        </div>
      </Card>

      <Card className="border-accent/40 p-5" data-testid="first-task">
        <p className="flex items-center gap-2 text-[15px] font-semibold text-fg"><Play className="size-4 text-accent" />{t("onb.done.firstTitle")}</p>
        <p className="mt-1 text-[13px] text-fg-2">{t("onb.done.firstBody")}</p>
        <div className="mt-3 flex flex-col gap-3 rounded-xl bg-surface-2 p-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[13.5px] text-fg" dir="auto">{first ? `${bi(first.name)} — ${first.prompt[locale]}` : t("onb.done.firstGeneric")}</p>
          <Link href={first ? `/chat?q=${encodeURIComponent(first.prompt[locale])}` : "/chat"} className="shrink-0"><Button icon={<ArrowRight className="size-4 rtl:rotate-180" />}>{t("onb.done.firstCta")}</Button></Link>
        </div>
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader title={t("onb.bp.agents")} />
          <ul className="divide-y divide-border px-5 pb-3 text-[13px]">
            {r.agents.map((a) => {
              const ag = bp.agents.find((x) => x.key === a.key);
              return (
                <li key={a.slug} className="flex items-center justify-between gap-2 py-2">
                  <Link href={`/agents/${a.slug}`} className="font-medium text-fg hover:text-accent"><span dir="rtl">{a.name}</span>{ag && <span className="font-normal text-fg-3"> · {bi(ag.title)}</span>}</Link>
                  <Badge tone={a.action === "created" ? "info" : "neutral"}>{a.action === "created" ? t("onb.bp.creates") : t("onb.bp.reuses")}</Badge>
                </li>
              );
            })}
          </ul>
          {r.deactivated.length > 0 && <p className="border-t border-border px-5 py-3 text-[12.5px] text-fg-3">{t("onb.bp.willDeactivate")}: {r.deactivated.map((d) => d.name).join("، ")}</p>}
        </Card>

        <div className="space-y-5">
          {r.integrationsToConnect.length > 0 && (
            <Card className="p-5">
              <p className="flex items-center gap-2 text-[15px] font-semibold text-fg"><Plug className="size-4 text-accent" />{t("onb.done.connect")}</p>
              <p className="mt-1 text-[13px] text-fg-2">{t("onb.done.connectBody")}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {r.integrationsToConnect.map((i) => <ConnectButton key={i.key} provider={i.key} name={bi(i.name)} />)}
              </div>
            </Card>
          )}
          {bp.workflows.length > 0 && (
            <Card>
              <CardHeader title={t("onb.bp.workflows")} />
              <ul className="space-y-2 px-5 pb-5">
                {bp.workflows.map((w) => (
                  <li key={w.key} className="flex items-center justify-between gap-3 text-[13px]">
                    <div className="min-w-0"><p className="font-medium text-fg">{bi(w.name)}</p><p className="truncate text-fg-3" dir="auto">{bi(w.description)}</p></div>
                    <div className="flex shrink-0 gap-1.5">
                      <Link href={`/chat?q=${encodeURIComponent(w.prompt[locale])}`}><Button size="sm" variant="secondary" icon={<Play className="size-3.5" />}>{t("onb.bp.run")}</Button></Link>
                      <Link href={`/schedules?${new URLSearchParams({ prompt: w.prompt[locale], title: bi(w.name), source: w.key })}`}><Button size="sm" variant="outline" icon={<CalendarClock className="size-3.5" />}>{t("sch.schedule")}</Button></Link>
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {r.validation.length > 0 && (
            <Card className="p-5">
              <p className="text-[14px] font-medium text-fg">{t("onb.done.validation")}</p>
              <ul className="mt-2 space-y-1 text-[12.5px] text-fg-3">{r.validation.map((v) => <li key={v.slug}><span className="font-mono">{v.slug}</span>: {v.warnings.join("; ")}</li>)}</ul>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

export function OnboardingView() {
  const { t } = useT();
  const { data, error, loading, reload, setData } = useApi<State>("/api/onboarding");
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  if (loading && !data) return <LoadingBlock rows={5} />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  const s = data!;
  const bp = s.blueprint;
  const pending = bp && ["proposed", "failed"].includes(bp.status);
  let view: "form" | "review" | "done";
  if (editing || !bp || (!pending && bp.status !== "applied")) view = "form";
  else view = pending ? "review" : "done";
  if (view === "form" && !s.canManage && bp) view = pending ? "review" : "done";

  const header = (
    <PageHeader icon={<Sparkles className="size-5" />} title={t("onb.title")} description={t("onb.subtitle")}
      actions={view === "form" && !bp && s.canManage && s.status !== "active" ? (
        <Button variant="ghost" onClick={async () => { await api("/api/onboarding/skip", { body: {} }); window.location.href = "/"; }}>{t("onb.skip")}</Button>
      ) : undefined} />
  );

  return (
    <div>
      {header}
      {!s.canManage && <div className="mb-4"><Alert tone="info">{t("onb.viewerNote")}</Alert></div>}
      {notice && <div className="mb-4"><Alert tone="warning">{notice}</Alert></div>}
      {view === "form" && <QuickForm state={s} onGenerated={() => { setEditing(false); setNotice(null); void reload(); }} />}
      {view === "review" && bp && (
        <BlueprintReview record={bp} profile={s.profile} impact={s.impact} canManage={s.canManage}
          onChanged={(r, n) => { setNotice(n ?? null); if (r) setData({ ...s, blueprint: r }); void reload(); }}
          onApproved={(r) => { setNotice(null); setData({ ...s, blueprint: r, status: "active" }); void reload(); }}
          onEditAnswers={() => setEditing(true)} />
      )}
      {view === "review" && !bp && <Card className="p-6 text-[13px] text-fg-3">{t("onb.bp.nothing")}</Card>}
      {view === "done" && bp && <Done record={bp} canManage={s.canManage} onRestart={() => setEditing(true)} />}
    </div>
  );
}

/** Dashboard entry point: shown until the workforce has been generated (or setup was skipped). */
export function OnboardingCard() {
  const { t } = useT();
  const { data } = useApi<State>("/api/onboarding");
  if (!data || !data.canManage || ["active", "skipped"].includes(data.status)) return null;
  const label = data.status === "proposed" ? t("onb.dash.review") : data.status === "in_progress" ? t("onb.dash.continue") : t("onb.dash.start");
  return (
    <Card className="mb-6 flex flex-col gap-4 border-accent/30 bg-accent-soft/40 p-5 sm:flex-row sm:items-center sm:justify-between" data-testid="onboarding-card">
      <div className="flex items-start gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-accent text-white"><Sparkles className="size-5" /></div>
        <div><p className="text-[15px] font-semibold text-fg">{t("onb.dash.title")}</p><p className="mt-0.5 text-[13px] text-fg-2">{t("onb.dash.body")}</p></div>
      </div>
      <Link href="/onboarding"><Button icon={<ArrowRight className="size-4 rtl:rotate-180" />}>{label}</Button></Link>
    </Card>
  );
}

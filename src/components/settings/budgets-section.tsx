"use client";

import { useEffect, useMemo, useState } from "react";
import { Wallet } from "lucide-react";
import { Alert, Button, Card, CardHeader, EmptyState, Field, Input, Select, Table, Td, Th, cx } from "@/components/ui";
import { useApp } from "@/components/providers";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { FeedbackMessage, useFeedback, type SettingsResponse, type WorkspaceSettings } from "./shared";

type Pair = { dailyCredits?: number; monthlyCredits?: number };
interface BudgetLine { scope: "workspace" | "department" | "agent"; key: string; label: string; period: "day" | "month"; limit: number; used: number; pct: number; state: "ok" | "warning" | "exceeded" }
interface BudgetsResponse {
  timezone: string; alertAtPct: number; budgets: BudgetLine[];
  departments: Array<{ key: string; name: string; nameAr: string }>;
  agents: Array<{ slug: string; name: string; nameAr: string | null; departmentKey: string | null }>;
}

const TIMEZONES = ["Asia/Riyadh", "Asia/Dubai", "Asia/Qatar", "Asia/Kuwait", "Asia/Bahrain", "Asia/Muscat", "Africa/Cairo", "Europe/London", "UTC"];
/**
 * Parses a credit amount typed as a plain number or with a K / M / B suffix ("250000", "250K", "2.5M", "1B").
 * "" = no limit (undefined); anything else that is not a whole, non-negative number = NaN.
 */
export function parseCredits(s: string): number | undefined {
  const v = s.trim().replace(/[,\s_]/g, "").toUpperCase();
  if (!v) return undefined;
  const m = /^(\d+(?:\.\d+)?)([KMB])?$/.exec(v);
  if (!m) return NaN;
  const n = Math.round(Number(m[1]) * (m[2] === "B" ? 1e9 : m[2] === "M" ? 1e6 : m[2] === "K" ? 1e3 : 1));
  return Number.isSafeInteger(n) ? n : NaN;
}

/** Credit amount input that accepts K / M / B shorthand; "" = no budget. */
function CreditInput({ value, onChange, disabled, label }: { value: string; onChange: (v: string) => void; disabled: boolean; label: string }) {
  const parsed = parseCredits(value);
  const bad = Number.isNaN(parsed);
  return (
    <div className="w-32">
      <Input type="text" inputMode="numeric" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} aria-label={label} aria-invalid={bad || undefined}
        className={cx("tabular-nums", bad && "border-danger")} dir="ltr" placeholder="—" title={parsed ? `${parsed.toLocaleString("en")} credits` : undefined} />
    </div>
  );
}

/** Exact, compact form of a stored limit (2500000 → "2.5M"; 1234567 stays as is) so saving never changes it. */
const toStr = (n?: number) => {
  if (!n) return "";
  for (const [size, suffix] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) {
    if (n >= size && n % (size / 100) === 0) return `${n / size}${suffix}`;
  }
  return String(n);
};
const toNum = (s: string) => { const n = parseCredits(s); return n === undefined || Number.isNaN(n) || n <= 0 ? undefined : n; };
const valid = (s: string) => !Number.isNaN(parseCredits(s));

/**
 * Resource hierarchy (Product Master V1.1 §9): workspace → department → agent budgets, daily and monthly, with an
 * alert threshold before the hard stop. Spend shown is the current calendar day / month in the chosen time zone.
 */
export function BudgetsSection({ data, onSaved }: { data: SettingsResponse; onSaved: () => Promise<void> }) {
  const { t, can, locale } = useApp();
  const admin = can("admin");
  const status = useApi<BudgetsResponse>("/api/budgets");
  const s = data.settings;
  const init = () => ({
    daily: toStr(s.dailyCreditLimit), monthly: toStr(s.budgets.monthlyCreditLimit), alertAtPct: String(s.budgets.alertAtPct), timezone: s.budgets.timezone,
    maxPerTask: toStr(s.budgets.maxCreditsPerTask),
    departments: Object.fromEntries(Object.entries(s.budgets.departments).map(([k, v]) => [k, { d: toStr(v.dailyCredits), m: toStr(v.monthlyCredits) }])) as Record<string, { d: string; m: string }>,
    agents: Object.fromEntries(Object.entries(s.budgets.agents).map(([k, v]) => [k, { d: toStr(v.dailyCredits), m: toStr(v.monthlyCredits) }])) as Record<string, { d: string; m: string }>,
  });
  const [form, setForm] = useState(init);
  const [saving, setSaving] = useState(false);
  const [fb, setFb] = useFeedback();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-sync only when the saved values change
  useEffect(() => setForm(init()), [JSON.stringify(s.budgets), s.dailyCreditLimit]);

  const allValues = [form.daily, form.monthly, form.maxPerTask, ...Object.values(form.departments).flatMap((p) => [p.d, p.m]), ...Object.values(form.agents).flatMap((p) => [p.d, p.m])];
  const formValid = allValues.every(valid);
  const pairOf = (rows: Record<string, { d: string; m: string }>) =>
    Object.fromEntries(Object.entries(rows).map(([k, p]) => [k, { dailyCredits: toNum(p.d), monthlyCredits: toNum(p.m) } as Pair]).filter(([, p]) => (p as Pair).dailyCredits || (p as Pair).monthlyCredits));
  const next: Partial<WorkspaceSettings> = {
    dailyCreditLimit: toNum(form.daily) ?? 0,
    budgets: {
      monthlyCreditLimit: toNum(form.monthly) ?? 0, alertAtPct: Number(form.alertAtPct), timezone: form.timezone,
      departments: pairOf(form.departments), agents: pairOf(form.agents), maxCreditsPerTask: toNum(form.maxPerTask) ?? 0,
    },
  };
  const dirty = JSON.stringify({ d: next.dailyCreditLimit, b: next.budgets }) !== JSON.stringify({ d: s.dailyCreditLimit, b: { ...s.budgets, departments: pairOf(init().departments), agents: pairOf(init().agents) } });

  const save = async () => {
    setSaving(true);
    try {
      await api("/api/settings", { method: "PATCH", body: next });
      await onSaved();
      await status.reload();
      setFb({ tone: "success", text: t("settings.budgets.saved") });
    } catch (e) {
      setFb({ tone: "danger", text: (e as Error).message });
    } finally { setSaving(false); }
  };

  const lines = useMemo(() => status.data?.budgets ?? [], [status.data]);
  const lineFor = (scope: BudgetLine["scope"], key: string, period: BudgetLine["period"]) => lines.find((l) => l.scope === scope && l.key === key && l.period === period);
  const name = (n: { name: string; nameAr: string | null }) => (locale === "ar" && n.nameAr ? n.nameAr : n.name);
  const setRow = (kind: "departments" | "agents", key: string, field: "d" | "m", v: string) =>
    setForm((f) => ({ ...f, [kind]: { ...f[kind], [key]: { ...(f[kind][key] ?? { d: "", m: "" }), [field]: v } } }));
  const attention = useMemo(() => lines.filter((l) => l.state !== "ok"), [lines]);

  const Usage = ({ l }: { l?: BudgetLine }) => !l ? <span className="text-fg-3">—</span> : (
    <div className="min-w-[110px]">
      <div className="flex items-baseline justify-between gap-2 text-[12px] tabular-nums" dir="ltr">
        <span className={cx(l.state === "exceeded" ? "text-danger" : l.state === "warning" ? "text-warning" : "text-fg-2")} >{l.used.toLocaleString("en")}</span>
        <span className="text-fg-3">/ {l.limit.toLocaleString("en")}</span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-valuenow={Math.round(l.pct * 100)} aria-valuemin={0} aria-valuemax={100}
        aria-label={t("settings.budgets.used", { pct: Math.round(l.pct * 100) })}>
        <div className={cx("h-full rounded-full", l.state === "exceeded" ? "bg-danger" : l.state === "warning" ? "bg-warning" : "bg-success")} style={{ width: `${Math.min(100, Math.round(l.pct * 100))}%` }} />
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      {attention.length > 0 && (
        <Alert tone={attention.some((l) => l.state === "exceeded") ? "danger" : "warning"} title={t("settings.budgets.attention")}>
          <ul className="list-disc ps-5">
            {attention.map((l) => <li key={`${l.scope}:${l.key}:${l.period}`}>{t(`settings.budgets.line.${l.state}`, { name: l.scope === "workspace" ? t("settings.budgets.workspace") : l.label, period: t(`settings.budgets.period.${l.period}`), pct: Math.round(l.pct * 100) })}</li>)}
          </ul>
        </Alert>
      )}

      <Card>
        <CardHeader title={<span className="inline-flex items-center gap-2"><Wallet className="size-4 text-fg-3" aria-hidden />{t("settings.budgets.title")}</span>}
          description={admin ? t("settings.budgets.desc") : t("settings.adminOnlyEdit")} />
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t("settings.budgets.daily")} hint={<Usage l={lineFor("workspace", "workspace", "day")} />}>
            <CreditInput value={form.daily} onChange={(v) => setForm((f) => ({ ...f, daily: v }))} disabled={!admin} label={t("settings.budgets.daily")} />
          </Field>
          <Field label={t("settings.budgets.monthly")} hint={<Usage l={lineFor("workspace", "workspace", "month")} />}>
            <CreditInput value={form.monthly} onChange={(v) => setForm((f) => ({ ...f, monthly: v }))} disabled={!admin} label={t("settings.budgets.monthly")} />
          </Field>
          <Field label={t("settings.budgets.alertAt")} hint={t("settings.budgets.alertAtHint")}>
            <Select value={form.alertAtPct} disabled={!admin} onChange={(e) => setForm((f) => ({ ...f, alertAtPct: e.target.value }))} className="w-28">
              {[50, 60, 70, 75, 80, 85, 90, 95].map((p) => <option key={p} value={p}>{p}%</option>)}
            </Select>
          </Field>
          <Field label={t("settings.budgets.timezone")} hint={t("settings.budgets.timezoneHint")}>
            <Select value={form.timezone} disabled={!admin} onChange={(e) => setForm((f) => ({ ...f, timezone: e.target.value }))}>
              {[...new Set([form.timezone, ...TIMEZONES])].map((z) => <option key={z} value={z}>{z}</option>)}
            </Select>
          </Field>
          <Field label={t("settings.budgets.maxPerTask")} hint={t("settings.budgets.maxPerTaskHint")}>
            <CreditInput value={form.maxPerTask} onChange={(v) => setForm((f) => ({ ...f, maxPerTask: v }))} disabled={!admin} label={t("settings.budgets.maxPerTask")} />
          </Field>
        </div>
      </Card>

      <Card className="min-w-0">
        <CardHeader title={t("settings.budgets.departments")} description={t("settings.budgets.departmentsDesc")} />
        {!status.data?.departments.length ? <EmptyState title={t("settings.budgets.noDepartments")} /> : (
          <Table>
            <thead><tr><Th>{t("settings.budgets.department")}</Th><Th>{t("settings.budgets.dailyShort")}</Th><Th>{t("settings.budgets.today")}</Th><Th>{t("settings.budgets.monthlyShort")}</Th><Th>{t("settings.budgets.thisMonth")}</Th></tr></thead>
            <tbody>
              {status.data.departments.map((d) => {
                const r = form.departments[d.key] ?? { d: "", m: "" };
                return (
                  <tr key={d.key}>
                    <Td className="font-medium text-fg">{name(d)}</Td>
                    <Td><CreditInput value={r.d} onChange={(v) => setRow("departments", d.key, "d", v)} disabled={!admin} label={`${name(d)} · ${t("settings.budgets.dailyShort")}`} /></Td>
                    <Td><Usage l={lineFor("department", d.key, "day")} /></Td>
                    <Td><CreditInput value={r.m} onChange={(v) => setRow("departments", d.key, "m", v)} disabled={!admin} label={`${name(d)} · ${t("settings.budgets.monthlyShort")}`} /></Td>
                    <Td><Usage l={lineFor("department", d.key, "month")} /></Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      <Card className="min-w-0">
        <CardHeader title={t("settings.budgets.agents")} description={t("settings.budgets.agentsDesc")} />
        {!status.data?.agents.length ? <EmptyState title={t("settings.budgets.noAgents")} /> : (
          <Table>
            <thead><tr><Th>{t("settings.budgets.agent")}</Th><Th>{t("settings.budgets.dailyShort")}</Th><Th>{t("settings.budgets.today")}</Th><Th>{t("settings.budgets.monthlyShort")}</Th><Th>{t("settings.budgets.thisMonth")}</Th></tr></thead>
            <tbody>
              {status.data.agents.map((a) => {
                const r = form.agents[a.slug] ?? { d: "", m: "" };
                return (
                  <tr key={a.slug}>
                    <Td className="font-medium text-fg">{name(a)}</Td>
                    <Td><CreditInput value={r.d} onChange={(v) => setRow("agents", a.slug, "d", v)} disabled={!admin} label={`${name(a)} · ${t("settings.budgets.dailyShort")}`} /></Td>
                    <Td><Usage l={lineFor("agent", a.slug, "day")} /></Td>
                    <Td><CreditInput value={r.m} onChange={(v) => setRow("agents", a.slug, "m", v)} disabled={!admin} label={`${name(a)} · ${t("settings.budgets.monthlyShort")}`} /></Td>
                    <Td><Usage l={lineFor("agent", a.slug, "month")} /></Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-[12px] text-fg-3">{t("settings.budgets.note")}</p>
        <FeedbackMessage fb={fb} onDismiss={() => setFb(null)} />
        {admin && <Button className="sm:ms-auto" loading={saving} disabled={!dirty || !formValid} onClick={save}>{t("action.save")}</Button>}
      </div>
    </div>
  );
}

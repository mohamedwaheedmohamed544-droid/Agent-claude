"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Dialog, ErrorState, Field, Input, Select, Skeleton, Table, Td, Textarea, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { belowTarget, EconomicsBadge, STATUS_TONE, useNum, useSar, type Economics } from "./shared";

export interface Plan {
  id: string; key: string; name: string; nameAr: string; description: string; interval: "month" | "year"; priceSar: number; creditsPerCycle: number;
  trialDays: number; trialCredits: number; status: "draft" | "active" | "archived"; sort: number; subscribers: number; economics: Economics;
}

export function PlansTab() {
  const { t } = useT();
  const sar = useSar();
  const num = useNum();
  const { data, error, reload } = useApi<{ plans: Plan[] }>("/api/admin/billing/plans");
  const [editing, setEditing] = useState<Plan | "new" | null>(null);
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton className="h-64" />;
  return (
    <Card data-testid="billing-plans">
      <CardHeader title={t("adm.bill.tab.plans")} description={t("adm.bill.plans.desc")}
        actions={<Button size="sm" icon={<Plus className="size-4" />} onClick={() => setEditing("new")}>{t("adm.bill.plans.new")}</Button>} />
      <Table>
        <thead><tr>
          <Th>{t("adm.bill.plan")}</Th><Th>{t("adm.bill.interval")}</Th><Th className="text-end">{t("adm.bill.price")}</Th>
          <Th className="text-end">{t("adm.bill.creditsPerCycle")}</Th><Th>{t("adm.bill.trial")}</Th><Th>{t("adm.bill.econ.title")}</Th>
          <Th>{t("adm.bill.status")}</Th><Th className="text-end">{t("adm.bill.live")}</Th><Th />
        </tr></thead>
        <tbody>
          {data.plans.length === 0 && <tr><Td className="text-fg-3">{t("adm.bill.noPlans")}</Td></tr>}
          {data.plans.map((p) => (
            <tr key={p.id}>
              <Td><div className="font-medium">{p.name}</div><div className="text-[12px] text-fg-3">{p.key}{p.nameAr && <> · <bdi>{p.nameAr}</bdi></>}</div></Td>
              <Td>{t(`adm.bill.interval.${p.interval}`)}</Td>
              <Td className="text-end tabular-nums">{sar(p.priceSar)}</Td>
              <Td className="text-end tabular-nums">{num(p.creditsPerCycle)}</Td>
              <Td>{p.trialDays ? t("adm.bill.trialSummary", { days: p.trialDays, credits: num(p.trialCredits) }) : "—"}</Td>
              <Td><EconomicsBadge e={p.economics} /></Td>
              <Td><Badge tone={STATUS_TONE[p.status]}>{t(`adm.bill.cat.${p.status}`)}</Badge></Td>
              <Td className="text-end tabular-nums">{num(p.subscribers)}</Td>
              <Td className="text-end"><Button size="sm" variant="secondary" onClick={() => setEditing(p)}>{t("adm.bill.edit")}</Button></Td>
            </tr>
          ))}
        </tbody>
      </Table>
      {editing && <PlanDialog plan={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); }} />}
    </Card>
  );
}

function PlanDialog({ plan, onClose, onSaved }: { plan: Plan | null; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({
    key: plan?.key ?? "", name: plan?.name ?? "", nameAr: plan?.nameAr ?? "", description: plan?.description ?? "", interval: plan?.interval ?? "month",
    priceSar: String(plan?.priceSar ?? ""), creditsPerCycle: String(plan?.creditsPerCycle ?? ""), trialDays: String(plan?.trialDays ?? 0),
    trialCredits: String(plan?.trialCredits ?? 0), status: plan?.status ?? "draft", sort: String(plan?.sort ?? 0), reason: "",
  });
  const [accept, setAccept] = useState(false);
  const [needsAccept, setNeedsAccept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const locked = Boolean(plan?.subscribers);

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    const body = {
      key: f.key.trim(), name: f.name.trim(), nameAr: f.nameAr.trim(), description: f.description.trim(), interval: f.interval,
      priceSar: Number(f.priceSar), creditsPerCycle: Number(f.creditsPerCycle), trialDays: Number(f.trialDays), trialCredits: Number(f.trialCredits),
      status: f.status, sort: Number(f.sort), reason: f.reason, ...(accept ? { acceptBelowTarget: true } : {}),
    };
    try {
      await api(plan ? `/api/admin/billing/plans/${plan.id}` : "/api/admin/billing/plans", { method: plan ? "PUT" : "POST", body });
      onSaved();
    } catch (x) {
      if (belowTarget(x)) setNeedsAccept(true);
      setErr((x as Error).message);
    } finally { setBusy(false); }
  };

  return (
    <Dialog open onClose={onClose} size="lg" title={plan ? t("adm.bill.plans.edit", { name: plan.name }) : t("adm.bill.plans.new")}
      description={locked ? t("adm.bill.plans.lockedNote") : t("adm.bill.plans.formNote")}
      footer={<><Button variant="secondary" onClick={onClose}>{t("adm.bill.cancel")}</Button>
        <Button type="submit" form="plan-form" loading={busy} disabled={f.reason.trim().length < 3}>{t("adm.bill.save")}</Button></>}>
      <form id="plan-form" onSubmit={save} className="grid gap-3 sm:grid-cols-2">
        <Field label={t("adm.bill.key")} hint={t("adm.bill.keyHint")}><Input value={f.key} onChange={set("key")} required disabled={locked} pattern="[a-z0-9][a-z0-9_\-]{1,40}" /></Field>
        <Field label={t("adm.bill.interval")}>
          <Select value={f.interval} onChange={set("interval")} disabled={locked}>
            <option value="month">{t("adm.bill.interval.month")}</option><option value="year">{t("adm.bill.interval.year")}</option>
          </Select>
        </Field>
        <Field label={t("adm.bill.name")}><Input value={f.name} onChange={set("name")} required maxLength={120} /></Field>
        <Field label={t("adm.bill.nameAr")}><Input value={f.nameAr} onChange={set("nameAr")} maxLength={120} dir="rtl" /></Field>
        <Field label={t("adm.bill.priceSar")}><Input type="number" min={0} step="0.01" value={f.priceSar} onChange={set("priceSar")} required /></Field>
        <Field label={t("adm.bill.creditsPerCycle")} hint={t("adm.bill.creditsPerCycleHint")}><Input type="number" min={0} step={1} value={f.creditsPerCycle} onChange={set("creditsPerCycle")} required /></Field>
        <Field label={t("adm.bill.trialDays")}><Input type="number" min={0} max={365} step={1} value={f.trialDays} onChange={set("trialDays")} /></Field>
        <Field label={t("adm.bill.trialCredits")}><Input type="number" min={0} step={1} value={f.trialCredits} onChange={set("trialCredits")} /></Field>
        <Field label={t("adm.bill.status")}>
          <Select value={f.status} onChange={set("status")}>
            {(["draft", "active", "archived"] as const).map((s) => <option key={s} value={s}>{t(`adm.bill.cat.${s}`)}</option>)}
          </Select>
        </Field>
        <Field label={t("adm.bill.sort")}><Input type="number" step={1} value={f.sort} onChange={set("sort")} /></Field>
        <div className="sm:col-span-2"><Field label={t("adm.bill.description")}><Textarea rows={2} value={f.description} onChange={set("description")} maxLength={2000} /></Field></div>
        <div className="sm:col-span-2"><Field label={t("adm.bill.reason")}><Input value={f.reason} onChange={set("reason")} maxLength={1000} required /></Field></div>
        {needsAccept && (
          <label className="flex items-center gap-2 text-[13px] sm:col-span-2">
            <input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} />{t("adm.bill.acceptBelow")}
          </label>
        )}
        {err && <div className="sm:col-span-2"><Alert tone="danger">{err}</Alert></div>}
      </form>
    </Dialog>
  );
}

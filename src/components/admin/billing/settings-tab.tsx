"use client";

import { useEffect, useState } from "react";
import { useT } from "@/components/providers";
import { Alert, Button, Card, CardHeader, ErrorState, Field, Input, Select, Skeleton, Table, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { pct, useDay } from "./shared";

type Wallet = "subscription" | "purchased" | "promotional" | "enterprise";
interface Settings {
  version: number; creditValueSar: number; targetMargin: number; minExecutionCredits: number;
  validityDays: { purchased: number | null; promotional: number | null; enterprise: number | null };
  consumptionOrder: Wallet[]; reason: string | null; createdBy: string; createdAt: string;
}

/** Credit denomination, target margin, minimum charge, expiry per wallet and consumption order (versioned). */
export function SettingsTab() {
  const { t } = useT();
  const day = useDay();
  const { data, error, reload } = useApi<{ current: Settings; costBudgetPerCreditSar: number; history: Settings[] }>("/api/admin/billing/settings");
  const [f, setF] = useState<null | Record<string, string>>(null);
  const [order, setOrder] = useState<Wallet[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  useEffect(() => {
    if (!data) return;
    const c = data.current;
    setF({
      creditValueSar: String(c.creditValueSar), targetMarginPct: String(Math.round(c.targetMargin * 10000) / 100), minExecutionCredits: String(c.minExecutionCredits),
      purchased: c.validityDays.purchased ? String(c.validityDays.purchased) : "", promotional: c.validityDays.promotional ? String(c.validityDays.promotional) : "",
      enterprise: c.validityDays.enterprise ? String(c.validityDays.enterprise) : "", reason: "",
    });
    setOrder(c.consumptionOrder);
  }, [data]);

  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data || !f) return <Skeleton className="h-64" />;
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const days = (v: string) => (v.trim() ? Number(v) : null);
  const budget = Number(f.creditValueSar) * (1 - Number(f.targetMarginPct) / 100);

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try {
      await api("/api/admin/billing/settings", { method: "PUT", body: {
        creditValueSar: Number(f.creditValueSar), targetMargin: Number(f.targetMarginPct) / 100, minExecutionCredits: Number(f.minExecutionCredits),
        validityDays: { purchased: days(f.purchased), promotional: days(f.promotional), enterprise: days(f.enterprise) }, consumptionOrder: order, reason: f.reason,
      } });
      setMsg({ tone: "success", text: t("adm.bill.settings.saved") });
      reload();
    } catch (x) { setMsg({ tone: "danger", text: (x as Error).message }); } finally { setBusy(false); }
  };

  const setOrderAt = (i: number, w: Wallet) => {
    const next = [...order];
    const j = next.indexOf(w);
    [next[i], next[j]] = [next[j], next[i]];
    setOrder(next);
  };

  return (
    <div className="space-y-6">
      <Card data-testid="billing-settings">
        <CardHeader title={t("adm.bill.settings.title", { v: data.current.version })} description={t("adm.bill.settings.desc")} />
        <form onSubmit={save} className="space-y-4 px-5 pb-5">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t("adm.bill.settings.creditValue")} hint={t("adm.bill.settings.creditValueHint")}><Input type="number" min={0} step="0.000001" value={f.creditValueSar} onChange={set("creditValueSar")} required /></Field>
            <Field label={t("adm.bill.settings.margin")}><Input type="number" min={0} max={99} step="0.01" value={f.targetMarginPct} onChange={set("targetMarginPct")} required /></Field>
            <Field label={t("adm.bill.settings.minCharge")}><Input type="number" min={0} step={1} value={f.minExecutionCredits} onChange={set("minExecutionCredits")} required /></Field>
          </div>
          <Alert tone="info">{t("adm.bill.settings.budget", { sar: Number.isFinite(budget) ? budget.toFixed(6) : "—" })}</Alert>
          <div className="grid gap-3 sm:grid-cols-3">
            {(["purchased", "promotional", "enterprise"] as const).map((w) => (
              <Field key={w} label={t("adm.bill.settings.validity", { wallet: t(`adm.bill.wallet.${w}`) })} hint={t("adm.bill.settings.validityHint")}>
                <Input type="number" min={1} max={3650} step={1} value={f[w]} onChange={set(w)} />
              </Field>
            ))}
          </div>
          <p className="text-[12.5px] text-fg-3">{t("adm.bill.settings.subscriptionExpiry")}</p>
          <div>
            <p className="mb-1.5 text-[13px] font-medium text-fg-2">{t("adm.bill.settings.order")}</p>
            <div className="grid gap-2 sm:grid-cols-4">
              {order.map((w, i) => (
                <Select key={i} aria-label={`${i + 1}`} value={w} onChange={(e) => setOrderAt(i, e.target.value as Wallet)}>
                  {(["subscription", "purchased", "promotional", "enterprise"] as const).map((o) => <option key={o} value={o}>{i + 1}. {t(`adm.bill.wallet.${o}`)}</option>)}
                </Select>
              ))}
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <Field label={t("adm.bill.reason")}><Input value={f.reason} onChange={set("reason")} maxLength={1000} required /></Field>
            <Button type="submit" loading={busy} disabled={f.reason.trim().length < 3}>{t("adm.bill.settings.save")}</Button>
          </div>
          {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        </form>
      </Card>
      <Card>
        <CardHeader title={t("adm.bill.settings.history")} />
        <Table>
          <thead><tr><Th>#</Th><Th>{t("adm.bill.settings.creditValue")}</Th><Th>{t("adm.bill.settings.margin")}</Th><Th>{t("adm.bill.settings.minCharge")}</Th><Th>{t("adm.bill.reason")}</Th><Th>{t("adm.bill.date")}</Th></tr></thead>
          <tbody>
            {data.history.map((h) => (
              <tr key={h.version}><Td>{h.version}</Td><Td className="tabular-nums">{h.creditValueSar}</Td><Td>{pct(h.targetMargin)}</Td><Td>{h.minExecutionCredits}</Td>
                <Td className="max-w-[320px] truncate">{h.reason ?? "—"}</Td><Td>{day(h.createdAt)}</Td></tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}

"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Dialog, ErrorState, Field, Input, Select, Skeleton, Table, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { belowTarget, EconomicsBadge, STATUS_TONE, useNum, useSar, type Economics } from "./shared";

export interface TopupPackage {
  id: string; key: string; name: string; nameAr: string; credits: number; priceSar: number; validityDays: number | null;
  status: "draft" | "active" | "archived"; sort: number; economics: Economics;
}

export function PackagesTab() {
  const { t } = useT();
  const sar = useSar();
  const num = useNum();
  const { data, error, reload } = useApi<{ packages: TopupPackage[] }>("/api/admin/billing/packages");
  const [editing, setEditing] = useState<TopupPackage | "new" | null>(null);
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton className="h-64" />;
  return (
    <Card data-testid="billing-packages">
      <CardHeader title={t("adm.bill.tab.packages")} description={t("adm.bill.packages.desc")}
        actions={<Button size="sm" icon={<Plus className="size-4" />} onClick={() => setEditing("new")}>{t("adm.bill.packages.new")}</Button>} />
      <Table>
        <thead><tr>
          <Th>{t("adm.bill.package")}</Th><Th className="text-end">{t("adm.bill.credits")}</Th><Th className="text-end">{t("adm.bill.price")}</Th>
          <Th>{t("adm.bill.validity")}</Th><Th>{t("adm.bill.econ.title")}</Th><Th>{t("adm.bill.status")}</Th><Th />
        </tr></thead>
        <tbody>
          {data.packages.length === 0 && <tr><Td className="text-fg-3">{t("adm.bill.noPackages")}</Td></tr>}
          {data.packages.map((p) => (
            <tr key={p.id}>
              <Td><div className="font-medium">{p.name}</div><div className="text-[12px] text-fg-3">{p.key}{p.nameAr && <> · <bdi>{p.nameAr}</bdi></>}</div></Td>
              <Td className="text-end tabular-nums">{num(p.credits)}</Td>
              <Td className="text-end tabular-nums">{sar(p.priceSar)}</Td>
              <Td>{p.validityDays ? t("adm.bill.days", { n: p.validityDays }) : t("adm.bill.validityDefault")}</Td>
              <Td><EconomicsBadge e={p.economics} /></Td>
              <Td><Badge tone={STATUS_TONE[p.status]}>{t(`adm.bill.cat.${p.status}`)}</Badge></Td>
              <Td className="text-end"><Button size="sm" variant="secondary" onClick={() => setEditing(p)}>{t("adm.bill.edit")}</Button></Td>
            </tr>
          ))}
        </tbody>
      </Table>
      {editing && <PackageDialog pkg={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); }} />}
    </Card>
  );
}

function PackageDialog({ pkg, onClose, onSaved }: { pkg: TopupPackage | null; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({
    key: pkg?.key ?? "", name: pkg?.name ?? "", nameAr: pkg?.nameAr ?? "", credits: String(pkg?.credits ?? ""), priceSar: String(pkg?.priceSar ?? ""),
    validityDays: pkg?.validityDays ? String(pkg.validityDays) : "", status: pkg?.status ?? "draft", sort: String(pkg?.sort ?? 0), reason: "",
  });
  const [accept, setAccept] = useState(false);
  const [needsAccept, setNeedsAccept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    const body = {
      key: f.key.trim(), name: f.name.trim(), nameAr: f.nameAr.trim(), credits: Number(f.credits), priceSar: Number(f.priceSar),
      validityDays: f.validityDays ? Number(f.validityDays) : null, status: f.status, sort: Number(f.sort), reason: f.reason,
      ...(accept ? { acceptBelowTarget: true } : {}),
    };
    try {
      await api(pkg ? `/api/admin/billing/packages/${pkg.id}` : "/api/admin/billing/packages", { method: pkg ? "PUT" : "POST", body });
      onSaved();
    } catch (x) {
      if (belowTarget(x)) setNeedsAccept(true);
      setErr((x as Error).message);
    } finally { setBusy(false); }
  };

  return (
    <Dialog open onClose={onClose} size="lg" title={pkg ? t("adm.bill.packages.edit", { name: pkg.name }) : t("adm.bill.packages.new")} description={t("adm.bill.packages.formNote")}
      footer={<><Button variant="secondary" onClick={onClose}>{t("adm.bill.cancel")}</Button>
        <Button type="submit" form="package-form" loading={busy} disabled={f.reason.trim().length < 3}>{t("adm.bill.save")}</Button></>}>
      <form id="package-form" onSubmit={save} className="grid gap-3 sm:grid-cols-2">
        <Field label={t("adm.bill.key")} hint={t("adm.bill.keyHint")}><Input value={f.key} onChange={set("key")} required pattern="[a-z0-9][a-z0-9_\-]{1,40}" /></Field>
        <Field label={t("adm.bill.status")}>
          <Select value={f.status} onChange={set("status")}>
            {(["draft", "active", "archived"] as const).map((s) => <option key={s} value={s}>{t(`adm.bill.cat.${s}`)}</option>)}
          </Select>
        </Field>
        <Field label={t("adm.bill.name")}><Input value={f.name} onChange={set("name")} required maxLength={120} /></Field>
        <Field label={t("adm.bill.nameAr")}><Input value={f.nameAr} onChange={set("nameAr")} maxLength={120} dir="rtl" /></Field>
        <Field label={t("adm.bill.credits")}><Input type="number" min={1} step={1} value={f.credits} onChange={set("credits")} required /></Field>
        <Field label={t("adm.bill.priceSar")}><Input type="number" min={0} step="0.01" value={f.priceSar} onChange={set("priceSar")} required /></Field>
        <Field label={t("adm.bill.validityDays")} hint={t("adm.bill.validityHint")}><Input type="number" min={1} max={3650} step={1} value={f.validityDays} onChange={set("validityDays")} /></Field>
        <Field label={t("adm.bill.sort")}><Input type="number" step={1} value={f.sort} onChange={set("sort")} /></Field>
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

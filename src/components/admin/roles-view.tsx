"use client";

import { useState } from "react";
import { useApp } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Dialog, ErrorState, Field, Input, PageHeader, Select, Skeleton, Table, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { PLATFORM_ROLES } from "@/lib/platform/roles";
import { useDate } from "./audit-table";

interface Holder { userId: string; email: string; name: string; role: string; grantedAt: string; mfaEnabled: boolean }

export function RolesView() {
  const { t } = useApp();
  const fmt = useDate();
  const { data, error, reload } = useApi<{ roles: Holder[]; me: string }>("/api/admin/roles");
  const [form, setForm] = useState({ email: "", role: "support", reason: "" });
  const [removing, setRemoving] = useState<Holder | null>(null);
  const [removeReason, setRemoveReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try {
      await api("/api/admin/roles", { body: form });
      setForm({ email: "", role: "support", reason: "" });
      setMsg({ tone: "success", text: t("adm.roles.saved") });
      await reload();
    } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!removing) return;
    setBusy(true); setMsg(null);
    try {
      await api(`/api/admin/roles/${removing.userId}`, { method: "DELETE", body: { reason: removeReason } });
      setMsg({ tone: "success", text: t("adm.roles.removed") });
      setRemoving(null); setRemoveReason("");
      await reload();
    } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); setRemoving(null); } finally { setBusy(false); }
  };

  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.roles")} description={t("adm.roles.desc")} />
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      <Card>
        {!data ? <div className="p-5"><Skeleton className="h-24" /></div> : (
          <Table>
            <thead><tr><Th>{t("adm.roles.person")}</Th><Th>{t("adm.roles.role")}</Th><Th>{t("adm.roles.mfa")}</Th><Th>{t("adm.roles.since")}</Th><Th /></tr></thead>
            <tbody>
              {data.roles.map((r) => (
                <tr key={r.userId} data-testid="role-row">
                  <Td>
                    <span className="block font-medium text-fg">{r.name}{r.userId === data.me && <span className="ms-1.5 text-[12px] font-normal text-fg-3">({t("adm.roles.you")})</span>}</span>
                    <span className="block text-[12.5px] text-fg-3" dir="ltr">{r.email}</span>
                  </Td>
                  <Td><Badge tone={r.role === "owner" ? "warning" : "neutral"}>{t(`adm.role.${r.role}`)}</Badge></Td>
                  <Td><Badge tone={r.mfaEnabled ? "success" : "danger"} dot>{r.mfaEnabled ? t("adm.roles.mfaOn") : t("adm.roles.mfaOff")}</Badge></Td>
                  <Td className="whitespace-nowrap text-[12.5px]">{fmt(r.grantedAt)}</Td>
                  <Td className="text-end"><Button size="sm" variant="outline" onClick={() => { setRemoving(r); setRemoveReason(""); }}>{t("adm.roles.remove")}</Button></Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      <Card>
        <CardHeader title={t("adm.roles.add")} description={t("adm.roles.reasonHint")} />
        <form onSubmit={save} className="grid gap-3 px-5 pb-5 md:grid-cols-[1.2fr_0.8fr_1.4fr_auto] md:items-end">
          <Field label={t("adm.roles.email")}><Input type="email" dir="ltr" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
          <Field label={t("adm.roles.role")}>
            <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              {PLATFORM_ROLES.map((r) => <option key={r} value={r}>{t(`adm.role.${r}`)}</option>)}
            </Select>
          </Field>
          <Field label={t("adm.roles.reason")}><Input required minLength={3} maxLength={1000} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
          <Button type="submit" loading={busy} disabled={!form.email || form.reason.trim().length < 3}>{t("adm.roles.save")}</Button>
        </form>
      </Card>
      <Dialog open={!!removing} onClose={() => setRemoving(null)} title={t("adm.roles.removeTitle", { name: removing?.name ?? "" })} description={t("adm.roles.removeBody")}
        footer={<>
          <Button variant="ghost" onClick={() => setRemoving(null)}>{t("mfa.cancel")}</Button>
          <Button variant="danger" loading={busy} disabled={removeReason.trim().length < 3} onClick={remove}>{t("adm.roles.remove")}</Button>
        </>}>
        <Field label={t("adm.roles.reason")} hint={t("adm.roles.reasonHint")}><Input autoFocus value={removeReason} onChange={(e) => setRemoveReason(e.target.value)} maxLength={1000} /></Field>
      </Dialog>
    </div>
  );
}

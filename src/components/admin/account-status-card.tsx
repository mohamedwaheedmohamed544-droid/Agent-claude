"use client";

import { useState } from "react";
import { useApp } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Field, Input, Select } from "@/components/ui";
import { api } from "@/lib/client/api";

export const ACCOUNT_TONE: Record<string, "success" | "warning" | "danger" | "neutral" | "info"> = {
  active: "success", trial: "info", past_due: "warning", suspended: "danger", cancelled: "danger",
};
const STATUSES = ["active", "trial", "past_due", "suspended", "cancelled"] as const;

export interface AccountInfo { status: string; reason: string | null; trialEndsAt: string | null; updatedAt: string | null }

/** Current account state of a customer, and (owner, finance) the control to change it with a reason. */
export function AccountStatusCard({ kind, id, account, canManage, onChanged }: {
  kind: string; id: string; account: AccountInfo; canManage: boolean; onChanged: () => void;
}) {
  const { t, locale } = useApp();
  const [status, setStatus] = useState(account.status);
  const [reason, setReason] = useState("");
  const [trialEnds, setTrialEnds] = useState(account.trialEndsAt ? account.trialEndsAt.slice(0, 10) : "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const fmt = (iso: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar" : "en", { dateStyle: "medium" }).format(new Date(iso));
  const blocking = status === "suspended" || status === "cancelled";

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try {
      const r = await api<{ pausedTasks: number }>(`/api/admin/customers/${kind}/${id}/status`, { method: "PUT", body: {
        status, reason, trialEndsAt: status === "trial" && trialEnds ? new Date(`${trialEnds}T23:59:59Z`).toISOString() : null,
      } });
      setReason("");
      setMsg({ tone: "success", text: t("adm.acct.saved", { n: r.pausedTasks }) });
      onChanged();
    } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); } finally { setBusy(false); }
  };

  return (
    <Card data-testid="account-status">
      <CardHeader title={t("adm.acct.title")}
        actions={<span data-testid="account-badge"><Badge tone={ACCOUNT_TONE[account.status] ?? "neutral"} dot>{t(`adm.acct.status.${account.status}`)}</Badge></span>}
        description={<>
          {account.status === "trial" && account.trialEndsAt && <span>{t("adm.acct.trialUntil", { date: fmt(account.trialEndsAt) })} · </span>}
          {account.reason && <span>{t("adm.acct.lastReason")}: {account.reason}</span>}
          {!account.reason && account.status === "active" && <span>{t("adm.acct.activeDesc")}</span>}
        </>} />
      {canManage && (
        <form onSubmit={save} className="space-y-3 px-5 pb-5">
          <div className="grid gap-3 md:grid-cols-[0.8fr_0.8fr_1.6fr_auto] md:items-end">
            <Field label={t("adm.acct.newStatus")}>
              <Select value={status} onChange={(e) => setStatus(e.target.value)}>
                {STATUSES.map((s) => <option key={s} value={s}>{t(`adm.acct.status.${s}`)}</option>)}
              </Select>
            </Field>
            <Field label={t("adm.acct.trialEnds")}>
              <Input type="date" value={trialEnds} onChange={(e) => setTrialEnds(e.target.value)} disabled={status !== "trial"} required={status === "trial"} />
            </Field>
            <Field label={t("adm.roles.reason")}><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} /></Field>
            <Button type="submit" variant={blocking ? "danger" : "primary"} loading={busy}
              disabled={reason.trim().length < 3 || (status === "trial" && !trialEnds)}>{t("adm.acct.save")}</Button>
          </div>
          {blocking && <Alert tone="warning">{t("adm.acct.blockingWarn")}</Alert>}
          {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        </form>
      )}
    </Card>
  );
}

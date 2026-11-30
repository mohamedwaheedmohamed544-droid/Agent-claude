"use client";

import { useCallback, useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { useApp } from "@/components/providers";
import { Button, Card, ErrorState, PageHeader, Select } from "@/components/ui";
import { api } from "@/lib/client/api";
import { AuditTable, IntegrityBanner, actionLabel, type AuditEntry, type Integrity } from "./audit-table";

const ACTIONS = [
  "platform.role.granted", "platform.role.changed", "platform.role.revoked", "platform.encryption.reencrypted", "platform.access.denied",
  "platform.mfa.enabled", "platform.mfa.recovery_codes_regenerated", "platform.session.started", "platform.account.locked", "platform.account.unlocked", "platform.customer.viewed", "platform.ai_policy.changed", "platform.tool.enabled", "platform.tool.disabled", "platform.account.status_changed",
];

export function AuditView() {
  const { t } = useApp();
  const [action, setAction] = useState("");
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [integrity, setIntegrity] = useState<Integrity | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState<"load" | "verify" | null>(null);

  const load = useCallback(async (before: string | null) => {
    setBusy("load"); setError(null);
    try {
      const qs = new URLSearchParams({ limit: "50" });
      if (action) qs.set("action", action);
      if (before) qs.set("before", before);
      const r = await api<{ entries: AuditEntry[]; nextBefore: string | null }>(`/api/admin/audit?${qs}`);
      setEntries((cur) => (before ? [...cur, ...r.entries] : r.entries));
      setNext(r.entries.length === 50 ? r.nextBefore : null);
    } catch (e) { setError(e as Error); } finally { setBusy(null); }
  }, [action]);
  useEffect(() => { void load(null); }, [load]);

  const verify = async () => {
    setBusy("verify");
    try { setIntegrity((await api<{ integrity: Integrity }>("/api/admin/audit?limit=1&verify=1")).integrity); }
    catch (e) { setError(e as Error); } finally { setBusy(null); }
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.audit")} description={t("adm.audit.desc")}
        actions={<>
          <Select aria-label={t("adm.audit.filter")} value={action} onChange={(e) => setAction(e.target.value)}>
            <option value="">{t("adm.audit.filter")}</option>
            {ACTIONS.map((a) => <option key={a} value={a}>{actionLabel(t, a)}</option>)}
          </Select>
          <Button variant="outline" loading={busy === "verify"} onClick={verify} icon={<ShieldCheck className="size-4" />}>{t("adm.audit.verify")}</Button>
        </>} />
      {integrity && <IntegrityBanner integrity={integrity} />}
      {error && <ErrorState error={error} onRetry={() => load(null)} />}
      <Card><AuditTable entries={entries} /></Card>
      {next && <div className="flex justify-center"><Button variant="outline" loading={busy === "load"} onClick={() => load(next)}>{t("adm.audit.more")}</Button></div>}
    </div>
  );
}

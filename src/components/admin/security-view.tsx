"use client";

import { useState } from "react";
import { RefreshCw, ShieldCheck } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, Field, Input, PageHeader, Skeleton, Stat } from "@/components/ui";
import { RecoveryCodes } from "./admin-gate";
import { useAdminError } from "./admin-login";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";

interface KeyStatus { configured: boolean; currentKeyId: string | null; previousKeyIds: string[]; pending: number; unknownKey: number }

/** The panel's second factor: status, new recovery codes, set up again on a new phone. */
function TwoFactorCard() {
  const { t } = useT();
  const toMessage = useAdminError();
  const { data, reload } = useApi<{ recoveryCodesLeft?: number }>("/api/admin/auth/session");
  const [action, setAction] = useState<"codes" | "reset" | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      if (action === "codes") {
        setCodes((await api<{ recoveryCodes: string[] }>("/api/admin/auth/mfa/recovery-codes", { body: { code } })).recoveryCodes);
        setAction(null); setCode(""); await reload();
      } else {
        await api("/api/admin/auth/mfa/reset", { body: { code } });
        window.location.assign("/admin-panel"); // the panel now shows the set-up with a new QR code
        return;
      }
    } catch (err) { setError(toMessage(err)); }
    setBusy(false);
  };

  return (
    <Card data-testid="admin-2fa-card">
      <CardHeader title={<span className="flex items-center gap-2"><ShieldCheck className="size-4 text-success" aria-hidden />{t("adm.2fa.cardTitle")}</span>}
        description={t("adm.2fa.cardDesc")}
        actions={<Badge tone="success" dot>{t("adm.2fa.on")}</Badge>} />
      <div className="space-y-4 px-5 pb-5">
        {data?.recoveryCodesLeft !== undefined && (
          <p className="text-[13px] text-fg-2" data-testid="admin-codes-left">{t("adm.2fa.codesLeft", { n: data.recoveryCodesLeft })}</p>
        )}
        {codes && (
          <Alert tone="success" title={t("adm.2fa.codesTitle")}>
            <p className="mb-3">{t("adm.2fa.codesBody")}</p>
            <RecoveryCodes codes={codes} />
          </Alert>
        )}
        {!action ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => { setAction("codes"); setError(null); setCodes(null); }}>{t("adm.2fa.newCodes")}</Button>
            <Button variant="outline" onClick={() => { setAction("reset"); setError(null); setCodes(null); }}>{t("adm.2fa.reset")}</Button>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            {action === "reset" && <Alert tone="warning">{t("adm.2fa.resetWarn")}</Alert>}
            <div className="flex flex-wrap items-end gap-2">
              <div className="w-48"><Field label={action === "reset" ? t("adm.2fa.codeOrRecovery") : t("adm.2fa.code")}>
                <Input value={code} onChange={(e) => setCode(e.target.value)} maxLength={20} dir="ltr" autoComplete="one-time-code" required autoFocus />
              </Field></div>
              <Button type="submit" variant={action === "reset" ? "danger" : "primary"} loading={busy} disabled={code.replace(/\s/g, "").length < 6}>
                {action === "reset" ? t("adm.2fa.resetConfirm") : t("adm.2fa.newCodes")}
              </Button>
              <Button type="button" variant="ghost" onClick={() => { setAction(null); setCode(""); setError(null); }}>{t("action.cancel")}</Button>
            </div>
            {error && <Alert tone="danger">{error}</Alert>}
          </form>
        )}
      </div>
    </Card>
  );
}

export function SecurityView() {
  const { t } = useT();
  const { data, error, reload } = useApi<KeyStatus>("/api/admin/encryption");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const reencrypt = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ reencrypted: number; remaining: number }>("/api/admin/encryption", { method: "POST" });
      setMsg({ tone: "success", text: t("adm.sec.reencrypted", { n: r.reencrypted, remaining: r.remaining }) });
      await reload();
    } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); } finally { setBusy(false); }
  };

  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.security")} description={t("adm.sec.desc")}
        actions={data?.configured && <Button loading={busy} onClick={reencrypt} icon={<RefreshCw className="size-4" />}>{t("adm.sec.reencrypt")}</Button>} />
      <TwoFactorCard />
      <h2 className="text-[15px] font-semibold">{t("adm.sec.encTitle")}</h2>
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      {!data ? <Skeleton className="h-28" /> : !data.configured ? <Alert tone="warning">{t("adm.sec.notConfigured")}</Alert> : (
        <Card className="p-5">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="key-status">
            <Stat label={t("adm.sec.current")} value={<span className="font-mono text-base" dir="ltr">{data.currentKeyId}</span>} />
            <Stat label={t("adm.sec.previous")} value={data.previousKeyIds.length} />
            <Stat label={t("adm.sec.pending")} value={data.pending} tone={data.pending ? "warning" : "success"} />
            <Stat label={t("adm.sec.unknown")} value={data.unknownKey} tone={data.unknownKey ? "danger" : "success"} />
          </div>
        </Card>
      )}
    </div>
  );
}

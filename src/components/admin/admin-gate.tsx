"use client";

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Button, Field, Input, Skeleton } from "@/components/ui";
import { api } from "@/lib/client/api";
import { AdminAuthFrame, useAdminError } from "./admin-login";
import { adminSignOut } from "./admin-shell";

interface Setup { secret: string; otpauthUri: string; qrCode: string }

const grouped = (s: string) => s.replace(/(.{4})/g, "$1 ").trim();

/** Recovery codes, shown once, with a copy button. */
export function RecoveryCodes({ codes }: { codes: string[] }) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(codes.join("\n")); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* clipboard unavailable */ }
  };
  return (
    <div className="space-y-3">
      <ul dir="ltr" data-testid="admin-recovery-codes" className="grid grid-cols-2 gap-1.5 rounded-lg bg-surface-2 p-3 font-mono text-[13px] text-fg">
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ul>
      <Button type="button" variant="outline" size="sm" onClick={copy} icon={copied ? <Check className="size-4" /> : <Copy className="size-4" />}>
        {copied ? t("adm.2fa.copied") : t("adm.2fa.copy")}
      </Button>
    </div>
  );
}

/** Setup code (first enrollment only), then QR code + manual key + code field. Used for the first set-up and after a reset. */
function SetupStep({ onEnabled }: { onEnabled: (codes: string[]) => void }) {
  const { t } = useT();
  const toMessage = useAdminError();
  const [setup, setSetup] = useState<Setup | null>(null);
  const [needCode, setNeedCode] = useState<"required" | "not_configured" | null>(null);
  const [setupCode, setSetupCode] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (withCode?: string) => {
    setBusy(true); setError(null);
    try {
      setSetup(await api<Setup>("/api/admin/auth/mfa/setup", { body: withCode ? { setupCode: withCode } : {} }));
      setNeedCode(null);
    } catch (e) {
      const c = (e as { code?: string }).code;
      if (c === "setup_code_required") setNeedCode("required");
      else if (c === "setup_code_not_configured") setNeedCode("not_configured");
      else { if (c === "invalid_setup_code") setNeedCode("required"); setError(toMessage(e)); }
      if ((e as { code?: string }).code === "account_locked") setTimeout(() => window.location.assign("/admin-panel/login"), 2500);
    } finally { setBusy(false); }
  };
  useEffect(() => { void start(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await api<{ recoveryCodes: string[] }>("/api/admin/auth/mfa/enable", { body: { code } });
      onEnabled(r.recoveryCodes);
    } catch (err) { setError(toMessage(err)); setBusy(false); }
  };

  if (needCode === "not_configured") return <div data-testid="admin-setup-code-missing"><Alert tone="warning">{t("adm.2fa.setupCodeMissing")}</Alert></div>;
  if (needCode === "required") {
    return (
      <form onSubmit={(e) => { e.preventDefault(); void start(setupCode); }} className="space-y-4" data-testid="admin-setup-code">
        <p className="text-[13px] text-fg-2">{t("adm.2fa.setupCodeHelp")}</p>
        <Field label={t("adm.2fa.setupCode")}>
          <Input type="password" autoComplete="off" value={setupCode} onChange={(e) => setSetupCode(e.target.value)} dir="ltr" required autoFocus />
        </Field>
        {error && <Alert tone="danger">{error}</Alert>}
        <Button type="submit" className="w-full" loading={busy} disabled={!setupCode.trim()}>{t("adm.2fa.setupCodeSubmit")}</Button>
      </form>
    );
  }

  return (
    <form onSubmit={confirm} className="space-y-4" data-testid="admin-2fa-setup">
      {!setup ? (error ? null : <Skeleton className="mx-auto size-56" />) : (
        <div className="space-y-3 text-center">
          {/* eslint-disable-next-line @next/next/no-img-element -- data: URL generated on the server */}
          <img src={setup.qrCode} alt={t("adm.2fa.qrAlt")} width={224} height={224} data-testid="admin-2fa-qr"
            className="mx-auto rounded-lg border border-border bg-white p-2" />
          <details className="text-start text-[13px]">
            <summary className="cursor-pointer font-medium text-accent">{t("adm.2fa.manual")}</summary>
            <code dir="ltr" data-testid="admin-2fa-secret" className="mt-2 block break-all rounded-lg bg-surface-2 px-3 py-2 font-mono text-[13px] tracking-wider text-fg">{grouped(setup.secret)}</code>
          </details>
        </div>
      )}
      <Field label={t("adm.2fa.code")}>
        <Input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} maxLength={8} dir="ltr" required />
      </Field>
      {error && <Alert tone="danger">{error}</Alert>}
      <Button type="submit" className="w-full" loading={busy} disabled={!setup || code.replace(/\s/g, "").length < 6}>{t("adm.2fa.confirm")}</Button>
    </form>
  );
}

/**
 * Shown instead of the panel to a signed-in session that has not passed the second factor: the set-up (QR code) the
 * first time, a code on every later sign-in.
 */
export function AdminGate({ mode }: { mode: "setup" | "verify" }) {
  const { t } = useT();
  const toMessage = useAdminError();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enter = () => window.location.assign("/admin-panel");

  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api("/api/admin/auth/mfa/verify", { body: { code } });
      enter();
    } catch (err) {
      setError(toMessage(err));
      setBusy(false);
      if ((err as { code?: string }).code === "account_locked") setTimeout(() => window.location.assign("/admin-panel/login"), 2500);
    }
  };

  const signOut = <div className="mt-4 text-center"><button type="button" onClick={() => void adminSignOut()} className="text-[13px] text-fg-3 hover:text-fg hover:underline">{t("adm.signOut")}</button></div>;

  if (codes) {
    return (
      <AdminAuthFrame title={t("adm.2fa.codesTitle")} description={t("adm.2fa.codesBody")}>
        <RecoveryCodes codes={codes} />
        <Button className="mt-5 w-full" onClick={enter}>{t("adm.2fa.codesDone")}</Button>
      </AdminAuthFrame>
    );
  }
  if (mode === "setup") {
    return (
      <AdminAuthFrame title={t("adm.2fa.setupTitle")} description={t("adm.2fa.setupDesc")}>
        <SetupStep onEnabled={setCodes} />
        {signOut}
      </AdminAuthFrame>
    );
  }
  return (
    <AdminAuthFrame title={t("adm.2fa.verifyTitle")} description={t("adm.2fa.verifyDesc")}>
      <form onSubmit={verify} className="space-y-4" data-testid="admin-2fa-verify">
        <Field label={t("adm.2fa.codeOrRecovery")}>
          <Input autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} maxLength={20} dir="ltr" required autoFocus />
        </Field>
        {error && <Alert tone="danger">{error}</Alert>}
        <Button type="submit" className="w-full" loading={busy} disabled={code.replace(/\s/g, "").length < 6}>{t("adm.2fa.verify")}</Button>
      </form>
      {signOut}
    </AdminAuthFrame>
  );
}

export { SetupStep };

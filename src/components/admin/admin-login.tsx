"use client";

import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Button, Card, Field, Input } from "@/components/ui";
import { api, ApiError } from "@/lib/client/api";
import { LanguageToggle } from "./admin-shell";

/** Translated message for the panel's sign-in and second-factor errors (the server's message is English). */
export function useAdminError() {
  const { t } = useT();
  return (err: unknown) => {
    if (err instanceof ApiError) {
      if (err.code === "invalid_credentials") return t("adm.login.wrong");
      if (err.code === "account_locked") return t("auth.err.account_locked", { n: (err.details as { retryAfterMinutes?: number } | undefined)?.retryAfterMinutes ?? 15 });
      if (err.code === "invalid_mfa_code") return t("auth.err.invalid_mfa_code");
      if (err.code === "invalid_setup_code") return t("adm.2fa.setupCodeWrong");
    }
    return (err as Error).message;
  };
}

/** Centered card used by the sign-in and second-factor screens. */
export function AdminAuthFrame({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <div className="grid min-h-dvh place-items-center bg-[#0d0c1d] px-4 py-10">
      <Card className="w-full max-w-md p-6 sm:p-8">
        <div className="mb-6 flex items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-amber-500 to-rose-500 text-white"><ShieldAlert className="size-5" aria-hidden /></span>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
            <p className="text-[13px] text-fg-3">{description}</p>
          </div>
        </div>
        {children}
        <div className="mt-6 flex justify-center"><LanguageToggle className="text-fg-3 hover:bg-surface-2 hover:text-fg" /></div>
      </Card>
    </div>
  );
}

export function AdminLogin() {
  const { t } = useT();
  const toMessage = useAdminError();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api("/api/admin/auth/session", { body: { username, password } });
      window.location.assign("/admin-panel");
    } catch (err) {
      setError(toMessage(err));
      setBusy(false);
    }
  };

  return (
    <AdminAuthFrame title={t("adm.login.title")} description={t("adm.login.desc")}>
      <form onSubmit={submit} className="space-y-4" data-testid="admin-login">
        <Field label={t("adm.login.username")}>
          <Input autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required autoFocus dir="ltr" />
        </Field>
        <Field label={t("adm.login.password")}>
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required dir="ltr" />
        </Field>
        {error && <Alert tone="danger">{error}</Alert>}
        <Button type="submit" className="w-full" loading={busy} disabled={!username || !password}>{t("adm.login.submit")}</Button>
      </form>
    </AdminAuthFrame>
  );
}

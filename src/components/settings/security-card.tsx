"use client";

import { useState } from "react";
import { KeyRound } from "lucide-react";
import { Alert, Button, Card, CardHeader, Field, Input } from "@/components/ui";
import { useApp } from "@/components/providers";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";

/** Change password (revokes other sessions) and sign out other devices. */
export function SecurityCard() {
  const { t } = useApp();
  const sessions = useApi<{ activeSessions: number }>("/api/auth/sessions");
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const change = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy("pw"); setMsg(null);
    try {
      const r = await api<{ otherSessionsRevoked: number }>("/api/auth/password", { body: { currentPassword: cur, newPassword: next } });
      setCur(""); setNext("");
      setMsg({ tone: "success", text: t("security.passwordChanged", { n: r.otherSessionsRevoked }) });
      await sessions.reload();
    } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); }
    finally { setBusy(null); }
  };
  const signOutOthers = async () => {
    setBusy("so"); setMsg(null);
    try {
      const r = await api<{ revoked: number }>("/api/auth/sessions", { method: "DELETE" });
      setMsg({ tone: "success", text: t("security.signedOut", { n: r.revoked }) });
      await sessions.reload();
    } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); }
    finally { setBusy(null); }
  };

  return (
    <Card>
      <CardHeader title={<span className="inline-flex items-center gap-2"><KeyRound className="size-4 text-fg-3" aria-hidden />{t("security.title")}</span>}
        description={t("security.desc")} />
      <div className="space-y-5 px-5 pb-5">
        <form onSubmit={change} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <Field label={t("security.current")}><Input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" required /></Field>
          <Field label={t("security.new")} hint={t("security.newHint")}><Input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={10} required /></Field>
          <Button type="submit" loading={busy === "pw"} disabled={!cur || next.length < 10}>{t("security.change")}</Button>
        </form>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <p className="text-[13px] text-fg-2">{t("security.sessions", { n: sessions.data?.activeSessions ?? 1 })}</p>
          <Button variant="outline" loading={busy === "so"} disabled={(sessions.data?.activeSessions ?? 1) <= 1} onClick={signOutOthers}>{t("security.signOutOthers")}</Button>
        </div>
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      </div>
    </Card>
  );
}

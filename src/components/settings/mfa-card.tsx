"use client";

import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Alert, Badge, Button, Card, CardHeader, Field, Input } from "@/components/ui";
import { useApp } from "@/components/providers";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";

interface Status { enabled: boolean; recoveryCodesLeft: number; requiredByPlatformRole: boolean; sessionVerified: boolean }
type Mode = "idle" | "password" | "scan" | "codes" | "disable" | "regenerate";

/** Two-step verification: enroll with an authenticator app, recovery codes, turn off (customers only). */
export function MfaCard() {
  const { t } = useApp();
  const status = useApi<Status>("/api/auth/mfa");
  const [mode, setMode] = useState<Mode>("idle");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const reset = (m: Mode = "idle") => { setMode(m); setPassword(""); setCode(""); setMsg(null); };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setMsg(null);
    try { await fn(); } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); } finally { setBusy(false); }
  };

  const start = (e: React.FormEvent) => { e.preventDefault(); void run(async () => {
    setSetup(await api<{ secret: string; otpauthUri: string }>("/api/auth/mfa/setup", { body: { password } }));
    setPassword(""); setMode("scan");
  }); };
  const confirm = (e: React.FormEvent) => { e.preventDefault(); void run(async () => {
    const r = await api<{ recoveryCodes: string[]; otherSessionsRevoked: number }>("/api/auth/mfa/enable", { body: { code } });
    setCodes(r.recoveryCodes); setCode(""); setSetup(null); setMode("codes");
    setMsg({ tone: "success", text: t("mfa.enabled", { n: r.otherSessionsRevoked }) });
    await status.reload();
  }); };
  const disable = (e: React.FormEvent) => { e.preventDefault(); void run(async () => {
    await api("/api/auth/mfa/disable", { body: { password, code } });
    reset(); setMsg({ tone: "success", text: t("mfa.disabled") });
    await status.reload();
  }); };
  const regenerate = (e: React.FormEvent) => { e.preventDefault(); void run(async () => {
    const r = await api<{ recoveryCodes: string[] }>("/api/auth/mfa/recovery-codes", { body: { code } });
    setCodes(r.recoveryCodes); setCode(""); setMode("codes");
    await status.reload();
  }); };
  const copy = async () => { await navigator.clipboard.writeText(codes.join("\n")); setCopied(true); };

  const s = status.data;
  const grouped = (k: string) => k.match(/.{1,4}/g)?.join(" ") ?? k;

  return (
    <Card>
      <CardHeader
        title={<span className="inline-flex items-center gap-2"><ShieldCheck className="size-4 text-fg-3" aria-hidden />{t("mfa.title")}</span>}
        description={t("mfa.desc")}
        actions={s && <Badge tone={s.enabled ? "success" : "neutral"} dot>{s.enabled ? t("mfa.on") : t("mfa.off")}</Badge>}
      />
      <div className="space-y-4 px-5 pb-5">
        {s?.requiredByPlatformRole && (!s.enabled || !s.sessionVerified) && <Alert tone="warning">{t("mfa.required")}</Alert>}

        {s && !s.enabled && mode === "idle" && <Button onClick={() => reset("password")}>{t("mfa.enable")}</Button>}

        {mode === "password" && (
          <form onSubmit={start} className="grid gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end">
            <Field label={t("mfa.password")}><Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
            <Button type="submit" loading={busy} disabled={!password}>{t("mfa.start")}</Button>
            <Button type="button" variant="ghost" onClick={() => reset()}>{t("mfa.cancel")}</Button>
          </form>
        )}

        {mode === "scan" && setup && (
          <form onSubmit={confirm} className="space-y-3">
            <p className="text-[13px] text-fg-2">{t("mfa.scan")}</p>
            <div className="flex flex-wrap items-center gap-3">
              <code dir="ltr" data-testid="mfa-secret" className="rounded-lg bg-surface-2 px-3 py-2 font-mono text-[13px] tracking-wider text-fg">{grouped(setup.secret)}</code>
              <a href={setup.otpauthUri} className="text-[13px] font-medium text-accent hover:underline">{t("mfa.openApp")}</a>
            </div>
            <p className="text-[13px] text-fg-2">{t("mfa.enterCode")}</p>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t("mfa.code")}><Input inputMode="numeric" autoComplete="one-time-code" dir="ltr" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} className="w-32" /></Field>
              <Button type="submit" loading={busy} disabled={code.length !== 6}>{t("mfa.confirm")}</Button>
              <Button type="button" variant="ghost" onClick={() => { setSetup(null); reset(); }}>{t("mfa.cancel")}</Button>
            </div>
          </form>
        )}

        {mode === "codes" && (
          <div className="space-y-3 rounded-xl border border-border p-4">
            <p className="text-sm font-medium text-fg">{t("mfa.codesTitle")}</p>
            <p className="text-[13px] text-fg-2">{t("mfa.codesDesc")}</p>
            <ul dir="ltr" data-testid="mfa-recovery-codes" className="grid grid-cols-2 gap-1.5 font-mono text-[13px] text-fg sm:grid-cols-5">
              {codes.map((c) => <li key={c} className="rounded bg-surface-2 px-2 py-1 text-center">{c}</li>)}
            </ul>
            <div className="flex gap-2">
              <Button variant="outline" onClick={copy}>{copied ? t("mfa.copied") : t("mfa.copy")}</Button>
              <Button onClick={() => { setCodes([]); setCopied(false); setMode("idle"); }}>{t("mfa.done")}</Button>
            </div>
          </div>
        )}

        {s?.enabled && mode === "idle" && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[13px] text-fg-2">{t("mfa.codesLeft", { n: s.recoveryCodesLeft })}</p>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => reset("regenerate")}>{t("mfa.regenerate")}</Button>
              {!s.requiredByPlatformRole && <Button variant="outline" onClick={() => reset("disable")}>{t("mfa.disable")}</Button>}
            </div>
          </div>
        )}

        {mode === "disable" && (
          <form onSubmit={disable} className="space-y-3">
            <p className="text-[13px] text-fg-2">{t("mfa.disableHint")}</p>
            <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end">
              <Field label={t("mfa.password")}><Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
              <Field label={t("mfa.code")}><Input dir="ltr" autoComplete="one-time-code" maxLength={11} value={code} onChange={(e) => setCode(e.target.value)} required /></Field>
              <Button type="submit" variant="danger" loading={busy} disabled={!password || !code}>{t("mfa.disable")}</Button>
              <Button type="button" variant="ghost" onClick={() => reset()}>{t("mfa.cancel")}</Button>
            </div>
          </form>
        )}

        {mode === "regenerate" && (
          <form onSubmit={regenerate} className="space-y-3">
            <p className="text-[13px] text-fg-2">{t("mfa.regenerateHint")}</p>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t("mfa.code")}><Input inputMode="numeric" dir="ltr" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} className="w-32" /></Field>
              <Button type="submit" loading={busy} disabled={code.length !== 6}>{t("mfa.regenerate")}</Button>
              <Button type="button" variant="ghost" onClick={() => reset()}>{t("mfa.cancel")}</Button>
            </div>
          </form>
        )}

        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      </div>
    </Card>
  );
}

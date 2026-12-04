"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, CheckCircle2, Languages } from "lucide-react";
import { api, ApiError } from "@/lib/client/api";
import { useT } from "@/components/providers";
import { Alert, Button, Field, Input, cx } from "@/components/ui";
import { CompanyFields, EMPTY_QUICK, NeedsFields, companyError, needsError, type QuickDraft } from "@/components/onboarding/company-form";

const SIGNUP_STEPS = ["onb.su.step.account", "onb.su.step.company", "onb.su.step.needs"] as const;

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const { t, locale } = useT();
  const params = useSearchParams();
  const [form, setForm] = useState({ name: "", email: "", password: "" });
  const [company, setCompany] = useState<QuickDraft>(EMPTY_QUICK);
  const [step, setStep] = useState(0);
  // Signing up from an invitation: only the account step; the email is the invited one.
  const inviteToken = mode === "signup" ? params.get("invite") : null;
  const [invite, setInvite] = useState<{ workspaceName: string; email: string } | null>(null);
  useEffect(() => {
    if (!inviteToken) return;
    api<{ workspaceName: string; email: string }>(`/api/invitations/${inviteToken}`).then((i) => { setInvite(i); setForm((f) => ({ ...f, email: i.email })); }).catch((e) => setError((e as Error).message));
  }, [inviteToken]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Second sign-in step when the account has two-step verification on.
  const [challenge, setChallenge] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  /** Sign-in errors in the user's language (the server's message is English). */
  const authError = (err: unknown) => {
    if (err instanceof ApiError && ["invalid_credentials", "account_locked", "invalid_mfa_code", "mfa_challenge_expired"].includes(err.code)) {
      const n = (err.details as { retryAfterMinutes?: number } | undefined)?.retryAfterMinutes ?? 15;
      return t(`auth.err.${err.code}`, { n });
    }
    return (err as Error).message;
  };
  const destination = () => { const next = params.get("next"); return next && next.startsWith("/") && !next.startsWith("//") ? next : "/"; };

  const verifyMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null); setBusy(true);
    try {
      await api("/api/auth/mfa/verify", { body: { challenge, code: mfaCode } });
      window.location.href = destination();
    } catch (err) {
      if (err instanceof ApiError && (err.code === "mfa_challenge_expired" || err.code === "account_locked")) { setChallenge(null); setMfaCode(""); }
      setError(authError(err));
      setBusy(false);
    }
  };
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  const goTo = (i: number) => { setError(null); setStep(i); };

  /** Sign-up is one flow: account → company → needs. The account is created only at the end, together with the company profile. */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (mode === "signup" && !inviteToken && step < 2) {
      if (step === 0) {
        if (!form.name.trim()) return setError(t("onb.su.err.name"));
        if (form.password.length < 10) return setError(t("auth.passwordHint"));
      }
      if (step === 1) { const k = companyError(company); if (k) return setError(t(k)); }
      return goTo(step + 1);
    }
    if (mode === "signup" && inviteToken && !form.name.trim()) return setError(t("onb.su.err.name"));
    if (mode === "signup" && !inviteToken) { const k = needsError(company); if (k) return setError(t(k)); }
    setBusy(true);
    try {
      let next = params.get("next");
      if (mode === "login") {
        const r = await api<{ mfaRequired?: boolean; challenge?: string }>("/api/auth/login", { body: { email: form.email, password: form.password } });
        if (r.mfaRequired && r.challenge) { setChallenge(r.challenge); setMfaCode(""); setBusy(false); return; }
      } else {
        if (inviteToken) {
          await api("/api/auth/signup", { body: { name: form.name, email: form.email, password: form.password, locale, inviteToken } });
          next = "/";
        } else {
          await api("/api/auth/signup", { body: { name: form.name, email: form.email, password: form.password, locale, onboarding: company } });
          next = "/onboarding";
        }
      }
      window.location.href = next && next.startsWith("/") && !next.startsWith("//") ? next : destination();
    } catch (err) {
      // Account problems (email taken, weak password) belong to the first step.
      if (mode === "signup" && err instanceof ApiError && (err.status === 409 || /password|email/i.test(err.message))) setStep(0);
      setError(mode === "login" ? authError(err) : (err as Error).message);
      setBusy(false);
    }
  };

  const switchLocale = () => {
    document.cookie = `nexus_locale=${locale === "en" ? "ar" : "en"}; path=/; max-age=31536000; samesite=lax`;
    window.location.reload();
  };

  return (
    <div className="grid min-h-dvh lg:grid-cols-[1.05fr_1fr]">
      <section className="relative hidden overflow-hidden bg-[#0d0c1d] p-12 text-white lg:flex lg:flex-col">
        <div className="pointer-events-none absolute -top-40 -start-40 size-[520px] rounded-full bg-indigo-600/30 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-48 end-0 size-[480px] rounded-full bg-violet-600/25 blur-3xl" />
        <div className="relative flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-500">
            <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round"><path d="M6 18V6l12 12V6" /></svg>
          </span>
          <span className="text-lg font-semibold tracking-tight">{t("app.name")}</span>
        </div>
        <div className="relative mt-auto max-w-md">
          <h2 className="text-[34px] font-semibold leading-tight tracking-tight">{t("auth.createSub")}</h2>
          <ul className="mt-8 space-y-3.5 text-[15px] text-white/80">
            {["auth.feature1", "auth.feature2", "auth.feature3"].map((k) => (
              <li key={k} className="flex items-center gap-3"><CheckCircle2 className="size-5 text-indigo-300" />{t(k)}</li>
            ))}
          </ul>
        </div>
        <p className="relative mt-16 text-sm text-white/40">{t("app.tagline")}</p>
      </section>
      <section className="flex flex-col px-6 py-8 sm:px-12">
        <div className="flex justify-end">
          <button onClick={switchLocale} className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-fg-2 hover:bg-surface-2">
            <Languages className="size-4" />{locale === "en" ? "العربية" : "English"}
          </button>
        </div>
        <div className={cx("mx-auto flex w-full flex-1 flex-col justify-center py-10", mode === "signup" ? "max-w-md" : "max-w-sm")}>
          {challenge ? (
            <form onSubmit={verifyMfa} className="space-y-4">
              <h1 className="text-2xl font-semibold tracking-tight text-fg">{t("auth.mfa.title")}</h1>
              <p className="text-sm text-fg-3">{t("auth.mfa.sub")}</p>
              <Field label={t("auth.mfa.code")} hint={t("auth.mfa.recoveryHint")}>
                <Input autoFocus required inputMode="numeric" autoComplete="one-time-code" dir="ltr" maxLength={11} value={mfaCode} onChange={(e) => setMfaCode(e.target.value.trim())} />
              </Field>
              {error && <Alert tone="danger">{error}</Alert>}
              <Button type="submit" size="lg" className="w-full justify-center" loading={busy} disabled={!mfaCode}>{t("auth.mfa.verify")}</Button>
              <button type="button" onClick={() => { setChallenge(null); setMfaCode(""); setError(null); }} className="w-full text-center text-sm font-medium text-accent hover:underline">{t("auth.mfa.back")}</button>
            </form>
          ) : (<>
          <h1 className="text-2xl font-semibold tracking-tight text-fg">{mode === "login" ? t("auth.welcome") : t("auth.createTitle")}</h1>
          <p className="mt-1.5 text-sm text-fg-3">{mode === "login" ? t("auth.welcomeSub") : t("auth.createSub")}</p>
          {invite && <div className="mt-5"><Alert tone="info">{t("inv.joining", { workspace: invite.workspaceName })}</Alert></div>}
          {mode === "signup" && !inviteToken && (
            <ol className="mt-6 flex items-center gap-2" aria-label="Sign-up steps">
              {SIGNUP_STEPS.map((k, i) => (
                <li key={k} className="flex flex-1 flex-col gap-1.5" aria-current={i === step ? "step" : undefined}>
                  <span className={cx("h-1 rounded-full", i <= step ? "bg-accent" : "bg-surface-3")} />
                  <span className={cx("text-[11.5px]", i === step ? "font-medium text-fg" : "text-fg-3")}>{i + 1}. {t(k)}</span>
                </li>
              ))}
            </ol>
          )}
          <form onSubmit={submit} className="mt-6 space-y-4" noValidate={mode === "signup"}>
            {(mode === "login" || step === 0) && (<>
              {mode === "signup" && <Field label={t("auth.name")}><Input required autoComplete="name" value={form.name} onChange={set("name")} maxLength={120} /></Field>}
              <Field label={t("auth.email")}><Input required type="email" autoComplete="email" value={form.email} onChange={set("email")} readOnly={Boolean(inviteToken)} dir="ltr" /></Field>
              <Field label={t("auth.password")} hint={mode === "signup" ? t("auth.passwordHint") : undefined}>
                <Input required type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} value={form.password} onChange={set("password")} minLength={mode === "signup" ? 10 : 1} dir="ltr" />
              </Field>
            </>)}
            {mode === "signup" && step === 1 && <CompanyFields value={company} onChange={setCompany} />}
            {mode === "signup" && step === 2 && <NeedsFields value={company} onChange={setCompany} />}
            {error && <Alert tone="danger">{error}</Alert>}
            {/* flex-wrap: on a phone the long "Create account & propose my team" button moves under "Back" instead of
                pushing the page wider than the screen. */}
            <div className="flex flex-wrap gap-2">
              {mode === "signup" && step > 0 && (
                <Button type="button" variant="outline" size="lg" onClick={() => goTo(step - 1)} icon={<ArrowLeft className="size-4 rtl:rotate-180" />}>{t("onb.back")}</Button>
              )}
              <Button type="submit" size="lg" className="flex-1 justify-center" loading={busy}>
                {mode === "login" ? t("auth.signIn") : inviteToken ? t("inv.signupCta") : step < 2 ? t("onb.su.continue") : t("onb.su.create")}
              </Button>
            </div>
          </form>
          <p className="mt-6 text-center text-sm text-fg-3">
            {mode === "login" ? t("auth.noAccount") : t("auth.haveAccount")}{" "}
            <Link href={mode === "login" ? "/signup" : "/login"} className="font-medium text-accent hover:underline">{mode === "login" ? t("auth.signUp") : t("auth.signIn")}</Link>
          </p>
          </>)}
        </div>
      </section>
    </div>
  );
}

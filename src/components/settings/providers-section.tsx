"use client";

import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Alert, Badge, Button, Card, CardHeader, Field, Input, Select, Switch } from "@/components/ui";
import { useApp } from "@/components/providers";
import { api } from "@/lib/client/api";
import { FeedbackMessage, useFeedback, type SettingsResponse } from "./shared";

type P = "anthropic" | "openai" | "google";
type Ai = SettingsResponse["settings"]["ai"];
const LEVELS = ["public", "internal", "confidential", "restricted"] as const;
const TIERS = ["fast", "standard", "advanced"] as const;

/**
 * Workspace AI provider policy (Blueprint §8): which providers may receive this workspace's data, up to which
 * classification, how calls are routed, and whether a failed call may fall back to another approved provider.
 */
export function ProvidersSection({ data, onSaved }: { data: SettingsResponse; onSaved: () => Promise<void> }) {
  const { t, can } = useApp();
  const admin = can("admin");
  const saved = data.settings.ai;
  const [ai, setAi] = useState<Ai>(saved);
  const [saving, setSaving] = useState(false);
  const [fb, setFb] = useFeedback();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-sync only when the saved policy changes
  useEffect(() => setAi(saved), [JSON.stringify(saved)]);
  const dirty = JSON.stringify(ai) !== JSON.stringify(saved);

  const toggle = (p: P, on: boolean) => setAi((a) => {
    const approved = on ? [...new Set([...a.approvedProviders, p])] : a.approvedProviders.filter((x) => x !== p);
    return { ...a, approvedProviders: approved, preferredProvider: approved.includes(a.preferredProvider as P) ? a.preferredProvider : null };
  });
  const setModel = (p: P, tier: (typeof TIERS)[number], v: string) =>
    setAi((a) => ({ ...a, models: { ...a.models, [p]: { ...(a.models[p] ?? {}), [tier]: v } } }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ai.approvedProviders.length) { setFb({ tone: "danger", text: t("settings.ai.needOne") }); return; }
    setSaving(true);
    try {
      const models = Object.fromEntries((["anthropic", "openai", "google"] as const).map((p) => [p, Object.fromEntries(TIERS.map((tier) => [tier, (ai.models[p]?.[tier] ?? "").trim()]))]));
      await api("/api/settings", { method: "PATCH", body: { ai: { ...ai, models } } });
      await onSaved();
      setFb({ tone: "success", text: t("settings.ai.saved") });
    } catch (err) {
      setFb({ tone: "danger", text: (err as Error).message });
    } finally { setSaving(false); }
  };

  return (
    <Card>
      <CardHeader title={<span className="inline-flex items-center gap-2"><ShieldCheck className="size-4 text-fg-3" aria-hidden />{t("settings.ai.title")}</span>}
        description={admin ? t("settings.ai.desc") : t("settings.adminOnlyEdit")} />
      <form onSubmit={save} className="space-y-5 px-5 pb-5">
        <Alert tone="info">{t("settings.ai.guarantee")}</Alert>
        <div className="space-y-3">
          {data.providers.map((p) => {
            const on = ai.approvedProviders.includes(p.id);
            return (
              <div key={p.id} className="rounded-xl border border-border p-4" data-testid={`provider-${p.id}`}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <Switch checked={on} onChange={(v) => toggle(p.id, v)} disabled={!admin} label={t("settings.ai.approve", { name: p.label })} />
                    <span className="font-medium text-fg">{p.label}</span>
                    {p.platformDisabled ? <Badge tone="danger">{t("settings.ai.platformDisabled")}</Badge>
                      : p.configured ? <Badge tone="success">{t("settings.ai.keyPresent")}</Badge> : <Badge tone="warning">{t("settings.ai.keyMissing")}</Badge>}
                  </div>
                  <label className="flex items-center gap-2 text-[13px] text-fg-3">
                    {t("settings.ai.ceiling")}
                    <Select value={ai.classificationCeiling[p.id]} disabled={!admin || !on} aria-label={t("settings.ai.ceiling")}
                      onChange={(e) => setAi((a) => ({ ...a, classificationCeiling: { ...a.classificationCeiling, [p.id]: e.target.value as (typeof LEVELS)[number] } }))}>
                      {LEVELS.map((l) => <option key={l} value={l}>{t(`classification.${l}`)}</option>)}
                    </Select>
                  </label>
                </div>
                {on && p.platformDisabled && <p className="mt-2 text-[12.5px] text-danger">{t("settings.ai.platformDisabledHint")}</p>}
                {on && !p.platformDisabled && !p.configured && <p className="mt-2 text-[12.5px] text-warning">{t("settings.ai.keyMissingHint")}</p>}
                {on && (
                  <div className="mt-3 grid gap-3 sm:grid-cols-3">
                    {TIERS.map((tier) => (
                      <Field key={tier} label={t(`settings.ai.tier.${tier}`)}>
                        <Input value={ai.models[p.id]?.[tier] ?? ""} placeholder={p.models[tier]} onChange={(e) => setModel(p.id, tier, e.target.value)}
                          disabled={!admin} maxLength={100} className="font-mono" dir="ltr" spellCheck={false} autoComplete="off" />
                      </Field>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label={t("settings.ai.routing")} hint={t(`settings.ai.routing.${ai.routing}.hint`)}>
            <Select value={ai.routing} disabled={!admin} onChange={(e) => setAi((a) => ({ ...a, routing: e.target.value as Ai["routing"] }))}>
              {(["balanced", "quality", "cost"] as const).map((r) => <option key={r} value={r}>{t(`settings.ai.routing.${r}`)}</option>)}
            </Select>
          </Field>
          <Field label={t("settings.ai.fallback")} hint={t(`settings.ai.fallback.${ai.fallback}.hint`)}>
            <Select value={ai.fallback} disabled={!admin} onChange={(e) => setAi((a) => ({ ...a, fallback: e.target.value as Ai["fallback"] }))}>
              {(["same_provider", "approved_providers"] as const).map((r) => <option key={r} value={r}>{t(`settings.ai.fallback.${r}`)}</option>)}
            </Select>
          </Field>
          <Field label={t("settings.ai.preferred")}>
            <Select value={ai.preferredProvider ?? ""} disabled={!admin} onChange={(e) => setAi((a) => ({ ...a, preferredProvider: (e.target.value || null) as Ai["preferredProvider"] }))}>
              <option value="">{t("settings.ai.preferredNone")}</option>
              {data.providers.filter((p) => ai.approvedProviders.includes(p.id)).map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </Select>
          </Field>
        </div>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <FeedbackMessage fb={fb} onDismiss={() => setFb(null)} />
          {admin && <Button type="submit" className="sm:ms-auto" loading={saving} disabled={!dirty}>{t("action.save")}</Button>}
        </div>
      </form>
    </Card>
  );
}

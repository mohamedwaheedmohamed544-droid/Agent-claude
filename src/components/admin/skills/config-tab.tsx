"use client";

import { useEffect, useState } from "react";
import { useT } from "@/components/providers";
import { Alert, Button, Card, CardHeader, ErrorState, Field, Input, Skeleton, Switch } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { useDate } from "../audit-table";
import { Mono, ReasonField, WorkspacePicker } from "./shared";

interface Settings {
  settings: { billingWorkspaceId: string | null; discoveryEnabled: boolean; autoSelect: number; suggest: number; maxIndex: number; contextBudgetTokens: number; updatedBy: string | null; updatedAt: string | null };
  platformSwitch: boolean; envBillingWorkspace: boolean; workspaces: Array<{ id: string; name: string; createdAt: string }>;
}

/** Configuration: billing workspace for generation and tests, the discovery switch and its thresholds. */
export function ConfigTab() {
  const { t } = useT();
  const fmt = useDate();
  const { data, error, reload } = useApi<Settings>("/api/admin/skills/settings");
  const [billing, setBilling] = useState<string | null>(null);
  const [billingName, setBillingName] = useState("");
  const [discovery, setDiscovery] = useState(true);
  const [autoSelect, setAutoSelect] = useState("0.55");
  const [suggest, setSuggest] = useState("0.35");
  const [maxIndex, setMaxIndex] = useState("6");
  const [budget, setBudget] = useState("6000");
  const [reason, setReason] = useState("");
  const [confirmPlatform, setConfirmPlatform] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  useEffect(() => {
    if (!data) return;
    const s = data.settings;
    setBilling(s.billingWorkspaceId); setDiscovery(s.discoveryEnabled);
    setAutoSelect(String(s.autoSelect)); setSuggest(String(s.suggest)); setMaxIndex(String(s.maxIndex)); setBudget(String(s.contextBudgetTokens ?? 6000));
    // The settings list holds the first workspaces only; keep the name picked in this session when it is not among them.
    const found = data.workspaces.find((w) => w.id === s.billingWorkspaceId)?.name;
    setBillingName((cur) => found ?? (s.billingWorkspaceId ? cur : ""));
  }, [data]);

  const a = Number(autoSelect), s = Number(suggest), m = Number(maxIndex), b = Number(budget);
  const errors = {
    autoSelect: !(a >= 0.3 && a <= 0.95) ? t("adm.sk.cfg.range", { min: 0.3, max: 0.95 }) : null,
    suggest: !(s >= 0.1 && s <= 0.9) ? t("adm.sk.cfg.range", { min: 0.1, max: 0.9 }) : s > a ? t("adm.sk.cfg.suggestAbove") : null,
    maxIndex: !(Number.isInteger(m) && m >= 0 && m <= 12) ? t("adm.sk.cfg.range", { min: 0, max: 12 }) : null,
    budget: !(Number.isInteger(b) && b >= 1000 && b <= 30000) ? t("adm.sk.cfg.range", { min: 1000, max: 30000 }) : null,
  };
  const invalid = Object.values(errors).some(Boolean);

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try {
      await api("/api/admin/skills/settings", { method: "PUT", body: { billingWorkspaceId: billing, ...(billing && billing !== data!.settings.billingWorkspaceId ? { confirmPlatformWorkspace: confirmPlatform } : {}), discoveryEnabled: discovery, autoSelect: a, suggest: s, maxIndex: m, contextBudgetTokens: b, reason: reason.trim() } });
      setReason(""); setConfirmPlatform(false); setMsg({ tone: "success", text: t("adm.sk.cfg.saved") });
      await reload();
    } catch (x) { setMsg({ tone: "danger", text: (x as Error).message }); } finally { setBusy(false); }
  };

  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton className="h-64" />;
  return (
    <form onSubmit={save} className="space-y-6" data-testid="skills-config">
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      <Card>
        <CardHeader title={t("adm.sk.cfg.billing")} description={t("adm.sk.cfg.billingDesc")} />
        <div className="space-y-3 px-5 pb-5">
          <p className="text-[13px] text-fg-2" data-testid="billing-current">
            {billing ? <>{t("adm.sk.cfg.billingCurrent")} <bdi className="font-medium text-fg">{billingName || "—"}</bdi> <Mono className="text-fg-3">{billing.slice(0, 8)}</Mono></>
              : data.envBillingWorkspace ? t("adm.sk.cfg.billingEnv") : t("adm.sk.cfg.billingNone")}
          </p>
          <WorkspacePicker label={t("adm.sk.cfg.billingPick")} value={billing} allowNone noneLabel={t("adm.sk.cfg.billingClear")}
            onChange={(id, name) => { setBilling(id); setBillingName(name ?? ""); setConfirmPlatform(false); }} />
          {billing && billing !== data.settings.billingWorkspaceId && (
            <label className="flex items-start gap-2 text-[13px] text-fg-2">
              <input type="checkbox" className="mt-0.5" checked={confirmPlatform} onChange={(e) => setConfirmPlatform(e.target.checked)} data-testid="confirm-platform-workspace" />
              <span>{t("adm.sk.cfg.confirmPlatform")}</span>
            </label>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader title={t("adm.sk.cfg.discovery")} description={t("adm.sk.cfg.discoveryDesc")} />
        <div className="space-y-4 px-5 pb-5">
          {!data.platformSwitch && <Alert tone="warning" title={t("adm.sk.cfg.forcedOff")}>{t("adm.sk.cfg.forcedOffBody")}</Alert>}
          <div className="flex items-center justify-between gap-4">
            <span>
              <span className="block text-[13.5px] font-medium text-fg">{t("adm.sk.cfg.discoveryLabel")}</span>
              <span className="text-[12.5px] text-fg-3">{discovery ? t("adm.sk.on") : t("adm.sk.off")}</span>
            </span>
            <Switch checked={discovery} onChange={setDiscovery} label={t("adm.sk.cfg.discoveryLabel")} />
          </div>
          <div className="grid gap-4 md:grid-cols-3">
            <Field label={t("adm.sk.cfg.autoSelect")} hint={t("adm.sk.cfg.autoSelectHint")} error={errors.autoSelect}>
              <Input type="number" step="0.01" min={0.3} max={0.95} value={autoSelect} onChange={(e) => setAutoSelect(e.target.value)} />
            </Field>
            <Field label={t("adm.sk.cfg.suggest")} hint={t("adm.sk.cfg.suggestHint")} error={errors.suggest}>
              <Input type="number" step="0.01" min={0.1} max={0.9} value={suggest} onChange={(e) => setSuggest(e.target.value)} />
            </Field>
            <Field label={t("adm.sk.cfg.maxIndex")} hint={t("adm.sk.cfg.maxIndexHint")} error={errors.maxIndex}>
              <Input type="number" step="1" min={0} max={12} value={maxIndex} onChange={(e) => setMaxIndex(e.target.value)} />
            </Field>
            <Field label={t("adm.sk.cfg.budget")} hint={t("adm.sk.cfg.budgetHint")} error={errors.budget}>
              <Input type="number" step="500" min={1000} max={30000} value={budget} onChange={(e) => setBudget(e.target.value)} data-testid="context-budget" />
            </Field>
          </div>
        </div>
      </Card>

      <Card className="p-5">
        <div className="grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
          <ReasonField value={reason} onChange={setReason} />
          <Button type="submit" loading={busy} disabled={invalid || reason.trim().length < 3 || Boolean(billing && billing !== data.settings.billingWorkspaceId && !confirmPlatform)}>{t("adm.sk.cfg.save")}</Button>
        </div>
        {data.settings.updatedAt && data.settings.updatedBy && <p className="mt-3 text-[12px] text-fg-3">{t("adm.sk.cfg.lastChange", { who: data.settings.updatedBy, when: fmt(data.settings.updatedAt) })}</p>}
      </Card>
    </form>
  );
}

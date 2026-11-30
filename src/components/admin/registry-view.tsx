"use client";

import { useEffect, useState } from "react";
import { useApp } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Dialog, ErrorState, Field, Input, PageHeader, Skeleton, Switch, Table, Td, Textarea, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";

interface Registry {
  policy: { disabledProviders: string[]; blockedModels: string[] };
  providers: Array<{ provider: string; label: string; configured: boolean; disabled: boolean }>;
  models: Array<{ provider: string; tier: string; model: string; capabilities: { tools: boolean | null; structured: boolean | null }; blocked: boolean }>;
  tools: Array<{ name: string; description: string; riskLevel: number; category: string; integration: string | null; enabled: boolean; disabledByWorkspaces: number }>;
}

const cap = (v: boolean | null) => (v === true ? "✓" : v === false ? "✗" : "?");

export function RegistryView({ canManage }: { canManage: boolean }) {
  const { t } = useApp();
  const { data, error, reload } = useApi<Registry>("/api/admin/registry");
  const [disabled, setDisabled] = useState<string[]>([]);
  const [blocked, setBlocked] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [tool, setTool] = useState<Registry["tools"][number] | null>(null);
  const [toolReason, setToolReason] = useState("");

  useEffect(() => {
    if (!data) return;
    setDisabled(data.policy.disabledProviders);
    setBlocked(data.policy.blockedModels.join("\n"));
  }, [data]);

  const savePolicy = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try {
      await api("/api/admin/registry/ai-policy", { method: "PUT", body: { disabledProviders: disabled, blockedModels: blocked.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), reason } });
      setReason(""); setMsg({ tone: "success", text: t("adm.reg.saved") });
      await reload();
    } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); } finally { setBusy(false); }
  };
  const toggleTool = async () => {
    if (!tool) return;
    setBusy(true); setMsg(null);
    try {
      await api(`/api/admin/registry/tools/${encodeURIComponent(tool.name)}`, { body: { enabled: !tool.enabled, reason: toolReason } });
      setTool(null); setToolReason("");
      await reload();
    } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); setTool(null); } finally { setBusy(false); }
  };

  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.registry")} description={t("adm.reg.desc")} />
      {!canManage && <Alert tone="info">{t("adm.reg.readOnly")}</Alert>}
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      {!data ? <Skeleton className="h-64" /> : (<>
        <form onSubmit={savePolicy} className="space-y-6">
          <Card>
            <CardHeader title={t("adm.reg.providers")} description={t("adm.reg.providersDesc")} />
            <ul className="divide-y divide-border px-5 pb-2" data-testid="registry-providers">
              {data.providers.map((p) => {
                const on = !disabled.includes(p.provider);
                return (
                  <li key={p.provider} className="flex items-center justify-between gap-4 py-3">
                    <span>
                      <span className="block font-medium text-fg">{p.label}</span>
                      {!p.configured && <span className="text-[12px] text-fg-3">{t("adm.reg.noKey")}</span>}
                    </span>
                    <span className="flex items-center gap-3">
                      <Badge tone={on ? "success" : "danger"} dot>{on ? t("adm.reg.enabled") : t("adm.reg.disabled")}</Badge>
                      <Switch checked={on} disabled={!canManage} label={p.label}
                        onChange={(v) => setDisabled((cur) => (v ? cur.filter((x) => x !== p.provider) : [...cur, p.provider]))} />
                    </span>
                  </li>
                );
              })}
            </ul>
          </Card>

          <Card>
            <CardHeader title={t("adm.reg.models")} description={t("adm.reg.modelsDesc")} />
            <Table>
              <thead><tr><Th>{t("adm.cust.provider")}</Th><Th>{t("adm.reg.tier")}</Th><Th>{t("analytics.col.model")}</Th><Th>{t("adm.reg.capabilities")}</Th><Th>{t("adm.reg.status")}</Th></tr></thead>
              <tbody>{data.models.map((m) => (
                <tr key={`${m.provider}-${m.tier}`} data-testid="registry-model">
                  <Td>{data.providers.find((p) => p.provider === m.provider)?.label ?? m.provider}</Td>
                  <Td>{t(`adm.reg.tier.${m.tier}`)}</Td>
                  <Td><bdi className="font-mono text-[12.5px]">{m.model}</bdi></Td>
                  <Td className="text-[12.5px]">{t("adm.reg.cap.tools")} {cap(m.capabilities.tools)} · {t("adm.reg.cap.structured")} {cap(m.capabilities.structured)}</Td>
                  <Td><Badge tone={m.blocked ? "danger" : "success"}>{m.blocked ? t("adm.reg.blocked") : t("adm.reg.allowed")}</Badge></Td>
                </tr>
              ))}</tbody>
            </Table>
            <div className="grid gap-3 px-5 py-4 md:grid-cols-2">
              <Field label={t("adm.reg.blockedList")} hint={t("adm.reg.blockedHint")}>
                <Textarea dir="ltr" rows={4} value={blocked} onChange={(e) => setBlocked(e.target.value)} disabled={!canManage} className="font-mono text-[12.5px]" />
              </Field>
              {canManage && (
                <div className="flex flex-col justify-end gap-3">
                  <Field label={t("adm.reg.reason")}><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} /></Field>
                  <Button type="submit" loading={busy} disabled={reason.trim().length < 3}>{t("adm.reg.save")}</Button>
                </div>
              )}
            </div>
          </Card>
        </form>

        <Card>
          <CardHeader title={t("adm.reg.tools")} description={t("adm.reg.toolsDesc")} />
          <Table>
            <thead><tr><Th>{t("adm.reg.tool")}</Th><Th>{t("adm.reg.category")}</Th><Th>{t("adm.reg.risk")}</Th><Th>{t("adm.reg.optedOut")}</Th><Th>{t("adm.reg.status")}</Th><Th /></tr></thead>
            <tbody>{data.tools.map((x) => (
              <tr key={x.name} data-testid="registry-tool">
                <Td><bdi className="block font-mono text-[12.5px] text-fg">{x.name}</bdi><span className="line-clamp-1 text-[12px] text-fg-3">{x.description}</span></Td>
                <Td className="text-[12.5px]">{x.category}{x.integration ? ` · ${x.integration}` : ""}</Td>
                <Td><Badge tone={x.riskLevel >= 4 ? "danger" : x.riskLevel === 3 ? "warning" : "neutral"}>{x.riskLevel}</Badge></Td>
                <Td className="tabular-nums">{x.disabledByWorkspaces}</Td>
                <Td><Badge tone={x.enabled ? "success" : "danger"} dot>{x.enabled ? t("adm.reg.enabled") : t("adm.reg.disabled")}</Badge></Td>
                <Td className="text-end">{canManage && <Button size="sm" variant="outline" onClick={() => { setTool(x); setToolReason(""); }}>{x.enabled ? t("adm.reg.turnOff") : t("adm.reg.turnOn")}</Button>}</Td>
              </tr>
            ))}</tbody>
          </Table>
        </Card>
      </>)}

      <Dialog open={!!tool} onClose={() => setTool(null)} title={tool ? t(tool.enabled ? "adm.reg.toolTitle.off" : "adm.reg.toolTitle.on", { name: tool.name }) : ""} description={t("adm.reg.toolBody")}
        footer={<>
          <Button variant="ghost" onClick={() => setTool(null)}>{t("mfa.cancel")}</Button>
          <Button variant={tool?.enabled ? "danger" : "primary"} loading={busy} disabled={toolReason.trim().length < 3} onClick={toggleTool}>{tool?.enabled ? t("adm.reg.turnOff") : t("adm.reg.turnOn")}</Button>
        </>}>
        <Field label={t("adm.roles.reason")}><Input autoFocus value={toolReason} onChange={(e) => setToolReason(e.target.value)} maxLength={1000} /></Field>
      </Dialog>
    </div>
  );
}

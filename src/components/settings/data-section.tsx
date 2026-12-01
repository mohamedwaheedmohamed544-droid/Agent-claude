"use client";

import { useEffect, useState } from "react";
import { Download, Trash2 } from "lucide-react";
import { Alert, Button, Card, CardHeader, Dialog, Field, Input, Select } from "@/components/ui";
import { useApp } from "@/components/providers";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { FeedbackMessage, useFeedback, type SettingsResponse } from "./shared";

type Retention = { conversationsDays: number; tasksDays: number; auditDays: number };
const OPTIONS: Record<keyof Retention, number[]> = {
  conversationsDays: [0, 30, 90, 180, 365, 730],
  tasksDays: [0, 30, 90, 180, 365, 730],
  auditDays: [0, 365, 730, 1095, 1825],
};

/**
 * Data & privacy (Product Master V1.1 §5, §10): export everything, set retention, and delete the workspace with a
 * grace period. Export and deletion are for the workspace owner; retention for admins.
 */
export function DataSection({ data, onSaved }: { data: SettingsResponse; onSaved: () => Promise<void> }) {
  const { t, can, locale, session, refreshSession } = useApp();
  const owner = session.currentWorkspace?.role === "owner";
  const admin = can("admin");
  const del = useApi<{ deletion: { scheduledFor: string; requestedBy: string | null } | null; graceDays: number }>("/api/workspaces/deletion");
  const saved: Retention = data.settings.retention ?? { conversationsDays: 0, tasksDays: 0, auditDays: 0 };
  const [ret, setRet] = useState<Retention>(saved);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-sync only when the saved values change
  useEffect(() => setRet(saved), [JSON.stringify(saved)]);
  const [fb, setFb] = useFeedback();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [typed, setTyped] = useState("");
  const name = session.currentWorkspace?.workspaceName ?? "";
  const dirty = JSON.stringify(ret) !== JSON.stringify(saved);
  const fmt = (d: string) => new Date(d).toLocaleString(locale === "ar" ? "ar" : "en", { dateStyle: "full", timeStyle: "short" });

  const saveRetention = async () => {
    setBusy("ret");
    try { await api("/api/settings", { method: "PATCH", body: { retention: ret } }); await onSaved(); setFb({ tone: "success", text: t("settings.data.retentionSaved") }); }
    catch (e) { setFb({ tone: "danger", text: (e as Error).message }); }
    finally { setBusy(null); }
  };
  const schedule = async () => {
    setBusy("del");
    try {
      await api("/api/workspaces/deletion", { body: { confirmName: typed } });
      setConfirm(false); setTyped("");
      await Promise.all([del.reload(), refreshSession()]);
    } catch (e) { setFb({ tone: "danger", text: (e as Error).message }); }
    finally { setBusy(null); }
  };
  const cancel = async () => {
    setBusy("cancel");
    try { await api("/api/workspaces/deletion", { method: "DELETE" }); await Promise.all([del.reload(), refreshSession()]); setFb({ tone: "success", text: t("settings.data.cancelled") }); }
    catch (e) { setFb({ tone: "danger", text: (e as Error).message }); }
    finally { setBusy(null); }
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title={t("settings.data.exportTitle")} description={t("settings.data.exportDesc")} />
        <div className="flex flex-col gap-3 px-5 pb-5 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[12.5px] text-fg-3">{t("settings.data.exportNote")}</p>
          {owner ? (
            <a href="/api/workspaces/export" download className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-accent px-3.5 py-2 text-[13px] font-medium text-white hover:opacity-90">
              <Download className="size-4" aria-hidden />{t("settings.data.export")}
            </a>
          ) : <p className="text-[12.5px] text-fg-3">{t("settings.data.ownerOnly")}</p>}
        </div>
      </Card>

      <Card>
        <CardHeader title={t("settings.data.retentionTitle")} description={admin ? t("settings.data.retentionDesc") : t("settings.adminOnlyEdit")} />
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-3">
          {(Object.keys(OPTIONS) as Array<keyof Retention>).map((k) => (
            <Field key={k} label={t(`settings.data.ret.${k}`)}>
              <Select value={String(ret[k])} disabled={!admin} onChange={(e) => setRet((r) => ({ ...r, [k]: Number(e.target.value) }))}>
                {OPTIONS[k].map((d) => <option key={d} value={d}>{d === 0 ? t("settings.data.keepForever") : t("settings.data.days", { n: d })}</option>)}
              </Select>
            </Field>
          ))}
        </div>
        <div className="flex flex-col gap-3 border-t border-border px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[12px] text-fg-3">{t("settings.data.retentionNote")}</p>
          {admin && <Button loading={busy === "ret"} disabled={!dirty} onClick={saveRetention}>{t("action.save")}</Button>}
        </div>
      </Card>

      <ConsentCard owner={owner} />

      <Card className="border-danger/40">
        <CardHeader title={t("settings.data.deleteTitle")} description={t("settings.data.deleteDesc", { days: del.data?.graceDays ?? 7 })} />
        <div className="space-y-3 px-5 pb-5">
          {del.data?.deletion ? (
            <>
              <Alert tone="danger" title={t("settings.data.scheduled", { date: fmt(del.data.deletion.scheduledFor) })}>{t("settings.data.scheduledBody")}</Alert>
              {owner && <Button variant="outline" loading={busy === "cancel"} onClick={cancel}>{t("settings.data.cancel")}</Button>}
            </>
          ) : owner ? (
            <Button variant="danger" icon={<Trash2 className="size-4" />} onClick={() => { setTyped(""); setConfirm(true); }}>{t("settings.data.delete")}</Button>
          ) : <p className="text-[12.5px] text-fg-3">{t("settings.data.ownerOnly")}</p>}
        </div>
      </Card>
      <FeedbackMessage fb={fb} onDismiss={() => setFb(null)} />

      <Dialog open={confirm} onClose={() => setConfirm(false)} size="sm" title={t("settings.data.deleteTitle")}
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>{t("action.cancel")}</Button>
          <Button variant="danger" loading={busy === "del"} disabled={typed.trim() !== name.trim()} onClick={schedule}>{t("settings.data.deleteConfirm")}</Button></>}>
        <div className="space-y-3 text-[13.5px] text-fg-2">
          <p>{t("settings.data.deleteBody", { days: del.data?.graceDays ?? 7 })}</p>
          <Field label={t("settings.data.typeName", { name })}>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoFocus />
          </Field>
        </div>
      </Dialog>
    </div>
  );
}

const SCOPES = ["quality_signals", "deidentified_patterns", "capability_gaps"] as const;

/** Central platform learning (Product Master V1.1 §8.2): explicit, scoped, withdrawable; off by default. */
function ConsentCard({ owner }: { owner: boolean }) {
  const { t, locale } = useApp();
  const c = useApi<{ enabled: boolean; scopes: string[]; decidedBy: string | null; decidedAt: string | null; transmitting: boolean; history: Array<{ action: string; scopes: string[]; by: string | null; at: string }> }>("/api/learning/consent");
  const [scopes, setScopes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (c.data) setScopes(c.data.scopes); }, [c.data]);
  const save = async (enabled: boolean) => {
    setBusy(true); setErr(null);
    try { c.setData(await api("/api/learning/consent", { body: { enabled, scopes: enabled ? scopes : [] } })); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };
  if (!c.data) return null;
  const changed = JSON.stringify([...scopes].sort()) !== JSON.stringify([...c.data.scopes].sort());
  return (
    <Card>
      <CardHeader title={t("learning.consent.title")} description={t("learning.consent.desc")} />
      <div className="space-y-3 px-5 pb-5">
        <Alert tone="info">{t("learning.consent.local")}</Alert>
        <p className="text-[13px] text-fg-2">
          {c.data.enabled
            ? t("learning.consent.on", { by: c.data.decidedBy ?? "—", date: c.data.decidedAt ? new Date(c.data.decidedAt).toLocaleDateString(locale === "ar" ? "ar" : "en") : "" })
            : t("learning.consent.off")}
        </p>
        <div className="space-y-2">
          {SCOPES.map((s) => (
            <label key={s} className="flex items-start gap-2 text-[13px] text-fg-2">
              <input type="checkbox" className="mt-0.5" checked={scopes.includes(s)} disabled={!owner || busy}
                onChange={(e) => setScopes((cur) => (e.target.checked ? [...cur, s] : cur.filter((x) => x !== s)))} />
              <span><span className="font-medium text-fg">{t(`learning.scope.${s}`)}</span> — {t(`learning.scope.${s}.desc`)}</span>
            </label>
          ))}
        </div>
        <p className="text-[12px] text-fg-3">{t("learning.consent.never")}</p>
        {!c.data.transmitting && <p className="text-[12px] text-fg-3">{t("learning.consent.notYet")}</p>}
        {err && <Alert tone="danger">{err}</Alert>}
        {owner ? (
          <div className="flex flex-wrap gap-2">
            <Button loading={busy} disabled={!scopes.length || (c.data.enabled && !changed)} onClick={() => save(true)}>{c.data.enabled ? t("learning.consent.update") : t("learning.consent.grant")}</Button>
            {c.data.enabled && <Button variant="outline" disabled={busy} onClick={() => save(false)}>{t("learning.consent.withdraw")}</Button>}
          </div>
        ) : <p className="text-[12.5px] text-fg-3">{t("settings.data.ownerOnly")}</p>}
      </div>
    </Card>
  );
}

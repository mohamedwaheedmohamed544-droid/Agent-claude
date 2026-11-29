"use client";

import { useState } from "react";
import { Webhook, Trash2 } from "lucide-react";
import { api } from "@/lib/client/api";
import { useApi, timeAgo } from "@/lib/client/hooks";
import { useApp } from "@/components/providers";
import { Alert, Button, Card, CardHeader, Input, useCopy } from "@/components/ui";

interface Trigger { id: string; name: string; fireCount: number; lastFiredAt: string | null; lastError: string | null; createdByName: string | null }

/** Webhook triggers: an external system POSTs to a secret URL to start the published workflow. */
export function TriggersCard({ workflowId, published, inputs }: { workflowId: string; published: boolean; inputs: Array<{ key: string }> }) {
  const { t } = useApp();
  const { data, reload } = useApi<{ triggers: Trigger[] }>(`/api/workflows/${workflowId}/triggers`);
  const [created, setCreated] = useState<{ url: string; secret: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copiedUrl, copyUrl] = useCopy();
  const [copiedSecret, copySecret] = useCopy();
  const body = JSON.stringify({ inputs: Object.fromEntries(inputs.map((i) => [i.key, "…"])) });
  return (
    <Card data-testid="wf-triggers">
      <CardHeader title={<span className="flex items-center gap-2"><Webhook className="size-4" />{t("wf.triggers")}</span>} description={t("wf.triggersHint")} />
      <div className="space-y-3 px-5 pb-5 text-[13px]">
        {!published && <p className="text-fg-3">{t("wf.triggersNeedPublish")}</p>}
        {created && (
          <div className="space-y-2 rounded-xl border border-warning/40 bg-warning-soft/40 p-3" data-testid="wf-trigger-secret">
            <p className="font-medium text-fg">{t("wf.triggerCreated")}</p>
            <div className="flex gap-2"><Input readOnly value={created.url} dir="ltr" aria-label="Webhook URL" /><Button size="sm" variant="outline" onClick={() => copyUrl(created.url)}>{copiedUrl ? "✓" : t("settings.invite.copy")}</Button></div>
            <div className="flex gap-2"><Input readOnly value={created.secret} dir="ltr" aria-label="Webhook secret" /><Button size="sm" variant="outline" onClick={() => copySecret(created.secret)}>{copiedSecret ? "✓" : t("settings.invite.copy")}</Button></div>
            <pre className="overflow-x-auto rounded-lg bg-surface-2 p-2 text-[11px]" dir="ltr">{`curl -X POST ${created.url} \\\n  -H "Authorization: Bearer <secret>" \\\n  -H "Content-Type: application/json" \\\n  -d '${body}'`}</pre>
          </div>
        )}
        {err && <Alert tone="danger">{err}</Alert>}
        <ul className="divide-y divide-border">
          {(data?.triggers ?? []).map((tr) => (
            <li key={tr.id} className="flex items-center justify-between gap-2 py-2">
              <span className="min-w-0"><span className="block font-medium text-fg">{tr.name}</span>
                <span className="block text-[11.5px] text-fg-3">{t("wf.triggerStats", { n: tr.fireCount })}{tr.lastFiredAt ? ` · ${timeAgo(tr.lastFiredAt, t)}` : ""}</span>
                {tr.lastError && <span className="block text-[11.5px] text-danger">{tr.lastError}</span>}</span>
              <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label={`Revoke ${tr.name}`}
                onClick={async () => { await api(`/api/workflows/${workflowId}/triggers/${tr.id}`, { method: "DELETE" }); await reload(); }} />
            </li>
          ))}
        </ul>
        <Button size="sm" variant="outline" icon={<Webhook className="size-3.5" />} loading={busy} onClick={async () => {
          setBusy(true); setErr(null);
          try { const r = await api<{ url: string; secret: string }>(`/api/workflows/${workflowId}/triggers`, { body: { name: "Webhook" } }); setCreated(r); await reload(); }
          catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
        }}>{t("wf.addTrigger")}</Button>
      </div>
    </Card>
  );
}

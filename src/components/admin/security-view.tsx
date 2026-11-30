"use client";

import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { useApp } from "@/components/providers";
import { Alert, Button, Card, ErrorState, PageHeader, Skeleton, Stat } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";

interface KeyStatus { configured: boolean; currentKeyId: string | null; previousKeyIds: string[]; pending: number; unknownKey: number }

export function SecurityView() {
  const { t } = useApp();
  const { data, error, reload } = useApi<KeyStatus>("/api/admin/encryption");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const reencrypt = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ reencrypted: number; remaining: number }>("/api/admin/encryption", { method: "POST" });
      setMsg({ tone: "success", text: t("adm.sec.reencrypted", { n: r.reencrypted, remaining: r.remaining }) });
      await reload();
    } catch (err) { setMsg({ tone: "danger", text: (err as Error).message }); } finally { setBusy(false); }
  };

  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.security")} description={t("adm.sec.desc")}
        actions={data?.configured && <Button loading={busy} onClick={reencrypt} icon={<RefreshCw className="size-4" />}>{t("adm.sec.reencrypt")}</Button>} />
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      {!data ? <Skeleton className="h-28" /> : !data.configured ? <Alert tone="warning">{t("adm.sec.notConfigured")}</Alert> : (
        <Card className="p-5">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="key-status">
            <Stat label={t("adm.sec.current")} value={<span className="font-mono text-base" dir="ltr">{data.currentKeyId}</span>} />
            <Stat label={t("adm.sec.previous")} value={data.previousKeyIds.length} />
            <Stat label={t("adm.sec.pending")} value={data.pending} tone={data.pending ? "warning" : "success"} />
            <Stat label={t("adm.sec.unknown")} value={data.unknownKey} tone={data.unknownKey ? "danger" : "success"} />
          </div>
        </Card>
      )}
    </div>
  );
}

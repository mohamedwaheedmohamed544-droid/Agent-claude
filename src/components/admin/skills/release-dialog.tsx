"use client";

import Link from "next/link";
import { useState } from "react";
import { Rocket } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Dialog, Switch, Table, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { Mono, ReasonField } from "./shared";

interface ReleaseItem { key: string; status: "activated" | "held" | "skipped" | "failed"; version: number | null; stage: string | null; reason: string | null; available: boolean | null }
interface ReleaseResult { items: ReleaseItem[]; activated: number; held: number; skipped: number; failed: number }
const CHUNK = 25;
const TONE = { activated: "success", held: "warning", skipped: "neutral", failed: "danger" } as const;

/**
 * Bulk release: the chosen skills go through submit → approve → activate in batches (each recorded per skill with the
 * owner's reason); optionally they are made available to every equipped agent. Skills that need a person are held.
 */
export function ReleaseDialog({ open, onClose, loadKeys, count, onDone }: {
  open: boolean; onClose: () => void; count: number; onDone: () => void;
  /** Resolves the keys to release (the selection, or every skill matching the current filters). */
  loadKeys: () => Promise<string[]>;
}) {
  const { t } = useT();
  const [reason, setReason] = useState("");
  const [ack, setAck] = useState(true);
  const [available, setAvailable] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<ReleaseResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const run = async () => {
    setBusy(true); setErr(null); setResult(null);
    try {
      const keys = await loadKeys();
      const all: ReleaseResult = { items: [], activated: 0, held: 0, skipped: 0, failed: 0 };
      setProgress({ done: 0, total: keys.length });
      for (let i = 0; i < keys.length; i += CHUNK) {
        const r = await api<ReleaseResult>("/api/admin/skills/release", { body: { keys: keys.slice(i, i + CHUNK), acknowledgeFindings: ack, makeAvailable: available, reason: reason.trim() } });
        all.items.push(...r.items);
        all.activated += r.activated; all.held += r.held; all.skipped += r.skipped; all.failed += r.failed;
        setProgress({ done: Math.min(keys.length, i + CHUNK), total: keys.length });
        setResult({ ...all, items: [...all.items] });
      }
      onDone();
    } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  const close = () => { if (busy) return; setResult(null); setProgress(null); setErr(null); setReason(""); onClose(); };
  const attention = result?.items.filter((i) => i.status === "held" || i.status === "failed") ?? [];

  return (
    <Dialog open={open} onClose={close} size="lg" title={t("adm.sk.rel.title", { n: count })} description={t("adm.sk.rel.desc")}
      footer={!result || busy ? (
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>{t("adm.sk.cancel")}</Button>
          <Button onClick={run} loading={busy} disabled={reason.trim().length < 3 || !count} icon={<Rocket className="size-4" />} data-testid="release-confirm">{t("adm.sk.rel.go")}</Button>
        </>
      ) : <Button onClick={close}>{t("adm.sk.rel.close")}</Button>}>
      <div className="space-y-3" data-testid="release-dialog">
        {!result && (
          <>
            <div className="flex items-center justify-between gap-3 text-[13px] text-fg-2">
              <span>{t("adm.sk.rel.available")}</span><Switch checked={available} onChange={setAvailable} label={t("adm.sk.rel.available")} disabled={busy} />
            </div>
            <div className="flex items-center justify-between gap-3 text-[13px] text-fg-2">
              <span>{t("adm.sk.rel.ack")}</span><Switch checked={ack} onChange={setAck} label={t("adm.sk.rel.ack")} disabled={busy} />
            </div>
            <ReasonField value={reason} onChange={setReason} />
          </>
        )}
        {progress && <p className="text-[13px] text-fg-2" data-testid="release-progress">{t("adm.sk.rel.progress", { done: progress.done, total: progress.total })}</p>}
        {err && <Alert tone="danger">{err}</Alert>}
        {result && (
          <Alert tone={result.held || result.failed ? "warning" : "success"}>
            <span data-testid="release-summary">{t("adm.sk.rel.summary", { activated: result.activated, held: result.held, skipped: result.skipped, failed: result.failed })}</span>
          </Alert>
        )}
        {attention.length > 0 && (
          <div className="max-h-72 overflow-auto rounded-lg border border-border">
            <Table>
              <thead><tr><Th>{t("adm.sk.fac.bundleSkill")}</Th><Th>{t("adm.sk.fac.bundleStatus")}</Th><Th>{t("adm.sk.fac.bundleDetail")}</Th></tr></thead>
              <tbody>{attention.map((i) => (
                <tr key={i.key} data-testid="release-item" data-status={i.status}>
                  <Td><Link href={`/admin-panel/skills/${i.key}?section=governance`} className="text-accent hover:underline"><Mono>{i.key}</Mono></Link></Td>
                  <Td><Badge tone={TONE[i.status]}>{t(`adm.sk.rel.status.${i.status}`)}</Badge></Td>
                  <Td className="text-[12.5px] text-fg-2">{i.reason ?? "—"}</Td>
                </tr>
              ))}</tbody>
            </Table>
          </div>
        )}
      </div>
    </Dialog>
  );
}

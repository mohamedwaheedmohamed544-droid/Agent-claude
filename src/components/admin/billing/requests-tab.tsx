"use client";

import Link from "next/link";
import { useState } from "react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Dialog, EmptyState, ErrorState, Field, Input, Skeleton, Table, Tabs, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { useDay } from "./shared";

type Status = "pending" | "completed" | "declined" | "withdrawn" | "all";
interface AdminRequest {
  id: string; kind: "subscribe" | "change_plan" | "topup" | "cancel" | "resume"; status: Exclude<Status, "all">; planName: string | null; packageName: string | null;
  withTrial: boolean; note: string | null; requester: string; createdAt: string; decidedAt: string | null; decisionNote: string | null;
  customer: { kind: "organization" | "workspace"; id: string; name: string | null };
}

const TONE: Record<string, "warning" | "success" | "danger" | "neutral"> = { pending: "warning", completed: "success", declined: "danger", withdrawn: "neutral" };

/** Customers' requests from their Billing page. Completing one applies it with the normal audited operation. */
export function RequestsTab({ onChanged }: { onChanged?: () => void }) {
  const { t } = useT();
  const day = useDay();
  const [status, setStatus] = useState<Status>("pending");
  const { data, error, reload } = useApi<{ requests: AdminRequest[] }>(`/api/admin/billing/requests?status=${status}`);
  const [deciding, setDeciding] = useState<{ r: AdminRequest; decision: "complete" | "decline" } | null>(null);
  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <Card data-testid="billing-requests">
      <CardHeader title={t("adm.bill.req.title")} description={t("adm.bill.req.desc")}
        actions={<Tabs<Status> value={status} onChange={setStatus} items={(["pending", "completed", "declined", "withdrawn", "all"] as const).map((s) => ({ value: s, label: t(`adm.bill.req.status.${s}`) }))} />} />
      {!data ? <div className="px-5 pb-5"><Skeleton className="h-32" /></div> : data.requests.length === 0 ? <EmptyState title={t("adm.bill.req.empty")} /> : (
        <Table>
          <thead><tr><Th>{t("adm.bill.req.customer")}</Th><Th>{t("adm.bill.req.request")}</Th><Th>{t("adm.bill.req.from")}</Th><Th>{t("adm.bill.date")}</Th><Th>{t("adm.bill.status")}</Th><Th /></tr></thead>
          <tbody>
            {data.requests.map((r) => (
              <tr key={r.id}>
                <Td>
                  <Link className="font-medium text-accent hover:underline" href={`/admin-panel/customers/${r.customer.kind}/${r.customer.id}`}>{r.customer.name ?? r.customer.id}</Link>
                  <div className="text-[12px] text-fg-3">{t(`adm.cust.kind.${r.customer.kind}`)}</div>
                </Td>
                <Td>
                  <div className="text-fg">{t(`adm.bill.req.kind.${r.kind}`, { plan: r.planName ?? "", package: r.packageName ?? "" })}{r.withTrial && <> · {t("adm.bill.req.withTrial")}</>}</div>
                  {r.note && <div className="max-w-[340px] text-[12px] text-fg-3">“{r.note}”</div>}
                  {r.decisionNote && r.status !== "pending" && <div className="max-w-[340px] text-[12px] text-fg-3">{t("adm.bill.req.decisionNote")}: {r.decisionNote}</div>}
                </Td>
                <Td className="text-[12.5px]"><bdi>{r.requester}</bdi></Td>
                <Td className="whitespace-nowrap">{day(r.createdAt)}</Td>
                <Td><Badge tone={TONE[r.status]}>{t(`adm.bill.req.status.${r.status}`)}</Badge></Td>
                <Td className="whitespace-nowrap text-end">
                  {r.status === "pending" && (
                    <span className="inline-flex gap-2">
                      <Button size="sm" onClick={() => setDeciding({ r, decision: "complete" })}>{t("adm.bill.req.complete")}</Button>
                      <Button size="sm" variant="secondary" onClick={() => setDeciding({ r, decision: "decline" })}>{t("adm.bill.req.decline")}</Button>
                    </span>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {deciding && <DecideDialog {...deciding} onClose={() => setDeciding(null)} onDone={() => { setDeciding(null); void reload(); onChanged?.(); }} />}
    </Card>
  );
}

function DecideDialog({ r, decision, onClose, onDone }: { r: AdminRequest; decision: "complete" | "decline"; onClose: () => void; onDone: () => void }) {
  const { t } = useT();
  const [reason, setReason] = useState("");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      await api(`/api/admin/billing/requests/${r.id}`, { body: { decision, reason, ...(reference ? { reference } : {}) } });
      onDone();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog open onClose={onClose} title={t(decision === "complete" ? "adm.bill.req.completeTitle" : "adm.bill.req.declineTitle")}
      description={t(decision === "complete" ? `adm.bill.req.completeDesc.${r.kind}` : "adm.bill.req.declineDesc")}
      footer={<><Button variant="secondary" onClick={onClose}>{t("adm.bill.cancel")}</Button>
        <Button variant={decision === "complete" ? "primary" : "danger"} loading={busy} disabled={reason.trim().length < 3} onClick={submit}>
          {t(decision === "complete" ? "adm.bill.req.complete" : "adm.bill.req.decline")}</Button></>}>
      <div className="space-y-3">
        <p className="text-[13.5px] text-fg">{r.customer.name} — {t(`adm.bill.req.kind.${r.kind}`, { plan: r.planName ?? "", package: r.packageName ?? "" })}</p>
        {decision === "complete" && r.kind === "topup" && (
          <Field label={t("adm.bill.cust.reference")}><Input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={200} placeholder={t("adm.bill.cust.referenceHint")} /></Field>
        )}
        <Field label={decision === "decline" ? t("adm.bill.req.declineReason") : t("adm.bill.reason")}
          hint={decision === "decline" ? t("adm.bill.req.declineHint") : undefined}>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} />
        </Field>
        {err && <Alert tone="danger">{err}</Alert>}
      </div>
    </Dialog>
  );
}

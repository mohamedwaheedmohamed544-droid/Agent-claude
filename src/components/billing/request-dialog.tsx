"use client";

import { useState } from "react";
import { useApp } from "@/components/providers";
import { Alert, Button, Dialog, Field, Textarea } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useBillingFormat } from "./format";
import type { BillingRequest, Plan, TopupPackage } from "./types";

export type RequestTarget =
  | { kind: "subscribe" | "change_plan"; plan: Plan; currentPriceSar?: number | null; currentInterval?: "month" | "year" | null }
  | { kind: "topup"; pkg: TopupPackage }
  | { kind: "cancel"; periodEnd: string }
  | { kind: "resume" };

/**
 * Confirms a billing request before it is sent to the platform team. Spells out what will happen (when a change
 * applies, what happens to credits) so nothing is a surprise; payment is arranged by the team.
 */
export function RequestDialog({ target, onClose, onSent }: { target: RequestTarget; onClose: () => void; onSent: (r: BillingRequest) => void }) {
  const { t, locale } = useApp();
  const f = useBillingFormat();
  const [note, setNote] = useState("");
  const [trial, setTrial] = useState(target.kind === "subscribe" && target.plan.trialDays > 0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const name = (x: { name: string; nameAr: string }) => (locale === "ar" && x.nameAr ? x.nameAr : x.name);

  const send = async () => {
    setBusy(true); setErr(null);
    try {
      const body = target.kind === "subscribe" ? { kind: target.kind, planId: target.plan.id, withTrial: trial, note: note || undefined }
        : target.kind === "change_plan" ? { kind: target.kind, planId: target.plan.id, note: note || undefined }
        : target.kind === "topup" ? { kind: target.kind, packageId: target.pkg.id, note: note || undefined }
        : { kind: target.kind, note: note || undefined };
      onSent(await api<BillingRequest>("/api/billing/requests", { body }));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  let title = ""; let lines: string[] = [];
  if (target.kind === "subscribe" || target.kind === "change_plan") {
    const p = target.plan;
    title = t(target.kind === "subscribe" ? "billing.req.subscribeTitle" : "billing.req.changeTitle", { name: name(p) });
    lines = [t("billing.req.planLine", { price: f.sar(p.priceSar), interval: t(`billing.interval.${p.interval}`), credits: f.num(p.creditsPerCycle) })];
    if (target.kind === "change_plan") {
      const upgrade = target.currentInterval === p.interval && (target.currentPriceSar ?? 0) < p.priceSar;
      lines.push(t(upgrade ? "billing.req.upgradeRule" : "billing.req.downgradeRule"));
    } else {
      lines.push(t("billing.req.creditsExpire"));
    }
  } else if (target.kind === "topup") {
    title = t("billing.req.topupTitle", { name: name(target.pkg) });
    lines = [t("billing.req.topupLine", { credits: f.num(target.pkg.credits), price: f.sar(target.pkg.priceSar) }),
      target.pkg.validityDays ? t("billing.req.topupValidity", { days: target.pkg.validityDays }) : t("billing.req.topupNoExpiry")];
  } else if (target.kind === "cancel") {
    title = t("billing.req.cancelTitle");
    lines = [t("billing.req.cancelLine", { date: f.day(target.periodEnd) }), t("billing.req.cancelCredits")];
  } else {
    title = t("billing.req.resumeTitle");
    lines = [t("billing.req.resumeLine")];
  }

  return (
    <Dialog open onClose={onClose} title={title} description={t("billing.req.how")}
      footer={<>
        <Button variant="secondary" onClick={onClose}>{t("action.cancel")}</Button>
        <Button variant={target.kind === "cancel" ? "danger" : "primary"} loading={busy} onClick={send} data-testid="send-request">{t("billing.req.send")}</Button>
      </>}>
      <div className="space-y-3">
        <ul className="list-disc space-y-1 ps-5 text-[13.5px] text-fg-2">{lines.map((l) => <li key={l}>{l}</li>)}</ul>
        {target.kind === "subscribe" && target.plan.trialDays > 0 && (
          <label className="flex items-center gap-2 text-[13.5px] text-fg">
            <input type="checkbox" checked={trial} onChange={(e) => setTrial(e.target.checked)} />
            {t("billing.req.withTrial", { days: target.plan.trialDays, credits: f.num(target.plan.trialCredits) })}
          </label>
        )}
        <Field label={t("billing.req.note")} hint={t("billing.req.noteHint")}>
          <Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
        </Field>
        {err && <Alert tone="danger">{err}</Alert>}
      </div>
    </Dialog>
  );
}

"use client";

import { useT } from "@/components/providers";
import { Badge } from "@/components/ui";

export interface Economics { revenuePerCreditSar: number | null; impliedMargin: number | null; targetMargin: number; belowTarget: boolean }

export function useSar() {
  const { locale } = useT();
  return (n: number) => new Intl.NumberFormat(locale === "ar" ? "ar" : "en", { style: "currency", currency: "SAR", maximumFractionDigits: 2 }).format(n);
}

export function useNum() {
  const { locale } = useT();
  return (n: number) => new Intl.NumberFormat(locale === "ar" ? "ar" : "en").format(n);
}

export function useDay() {
  const { locale } = useT();
  return (iso: string | Date | null | undefined) => iso ? new Intl.DateTimeFormat(locale === "ar" ? "ar" : "en", { dateStyle: "medium" }).format(new Date(iso)) : "—";
}

export const pct = (n: number | null) => (n === null ? "—" : `${(n * 100).toFixed(1)}%`);

/** Effective revenue per credit and implied margin, flagged when below the target. */
export function EconomicsBadge({ e }: { e: Economics }) {
  const { t } = useT();
  if (e.revenuePerCreditSar === null) return <span className="text-fg-3">—</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5" title={t("adm.bill.econ.hint")}>
      <span className="tabular-nums">{e.revenuePerCreditSar.toFixed(4)}</span>
      <Badge tone={e.belowTarget ? "warning" : "success"}>{t("adm.bill.econ.margin", { pct: pct(e.impliedMargin) })}</Badge>
    </span>
  );
}

export const STATUS_TONE: Record<string, "success" | "warning" | "danger" | "neutral" | "info"> = {
  active: "success", draft: "neutral", archived: "neutral", trialing: "info", past_due: "warning", cancelled: "danger",
};

/** Error details of a 400 below_target_margin answer (the item can be saved by accepting the lower margin). */
export function belowTarget(err: unknown): boolean {
  const d = (err as { details?: { code?: string } } | null)?.details;
  return d?.code === "below_target_margin";
}

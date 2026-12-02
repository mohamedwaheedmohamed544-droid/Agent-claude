"use client";

import { useMemo } from "react";
import { useT } from "@/components/providers";
import { formatTokens } from "@/components/tasks/utils";

/** Formatting for the Billing page (Latin digits in Arabic, like the rest of the app). */
export function useBillingFormat() {
  const { locale } = useT();
  return useMemo(() => {
    const tag = locale === "ar" ? "ar-u-nu-latn" : "en";
    const sar = new Intl.NumberFormat(tag, { style: "currency", currency: "SAR", minimumFractionDigits: 0, maximumFractionDigits: 2 });
    const num = new Intl.NumberFormat(tag, { maximumFractionDigits: 0 });
    const day = new Intl.DateTimeFormat(tag, { dateStyle: "medium" });
    const dayTime = new Intl.DateTimeFormat(tag, { dateStyle: "medium", timeStyle: "short" });
    return {
      sar: (v: number) => sar.format(v),
      num: (v: number) => num.format(v),
      tokens: (v: number) => formatTokens(v),
      day: (iso: string | null | undefined) => (iso ? day.format(new Date(iso)) : "—"),
      dayTime: (iso: string) => dayTime.format(new Date(iso)),
      /** Whole days from now until `iso` (0 when past). */
      daysUntil: (iso: string) => Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000)),
    };
  }, [locale]);
}

"use client";

import { useState } from "react";
import { useT } from "@/components/providers";
import { Field, Input } from "@/components/ui";
import { EMAIL_PROVIDERS, INDUSTRIES, LANGUAGES, SIZES, type QuickAnswers } from "@/lib/onboarding/schema";
import { recommendHelpAreas, visibleHelpAreas } from "@/lib/onboarding/recommend";
import { Chips, Question, RadioCards, useBi } from "./controls";

export type QuickDraft = Partial<Omit<QuickAnswers, "help">> & { help: string[] };
export const EMPTY_QUICK: QuickDraft = { companyName: "", country: "SA", help: [] };

/** Returns the i18n key of the first problem in the company section, or null when it is complete. */
export function companyError(d: QuickDraft): string | null {
  if (!d.companyName?.trim()) return "onb.su.err.company";
  if (!d.industry) return "onb.su.err.industry";
  if (!d.size) return "onb.su.err.size";
  if (!d.language) return "onb.su.err.language";
  return null;
}
export function needsError(d: QuickDraft): string | null {
  if (!d.help.length) return "onb.su.err.help";
  if (!d.email) return "onb.su.err.email";
  return null;
}

/** Company basics: 4 questions. */
export function CompanyFields({ value, onChange }: { value: QuickDraft; onChange: (v: QuickDraft) => void }) {
  const { t } = useT();
  return (
    <div className="space-y-5">
      <Field label={t("onb.q.companyName")}>
        <Input value={value.companyName ?? ""} onChange={(e) => onChange({ ...value, companyName: e.target.value })} maxLength={120} dir="auto" autoComplete="organization" />
      </Field>
      <Question label={t("onb.q.industry")} required>
        <RadioCards name={t("onb.q.industry")} options={INDUSTRIES} value={value.industry} onChange={(x) => onChange({ ...value, industry: x })} columns={2} />
      </Question>
      <Question label={t("onb.q.size")} required>
        <RadioCards name={t("onb.q.size")} options={SIZES} value={value.size} onChange={(x) => onChange({ ...value, size: x })} columns={2} />
      </Question>
      <Question label={t("onb.q.language")} required>
        <RadioCards name={t("onb.q.language")} options={LANGUAGES} value={value.language} onChange={(x) => onChange({ ...value, language: x })} />
      </Question>
    </div>
  );
}

/**
 * What the digital team should handle + email provider: 2 questions.
 * Areas suggested for the industry come first (src/lib/onboarding/recommend.ts); every other area is one click away,
 * and anything already selected stays visible, so going back and changing the industry never drops a choice.
 */
export function NeedsFields({ value, onChange }: { value: QuickDraft; onChange: (v: QuickDraft) => void }) {
  const { t } = useT();
  const bi = useBi();
  const [showAll, setShowAll] = useState(false);
  const rec = recommendHelpAreas({ industry: value.industry, size: value.size });
  const { shown, hiddenCount } = visibleHelpAreas(rec, value.help, showAll);
  return (
    <div className="space-y-5">
      <Question label={t("onb.su.help")} hint={`${bi(rec.reason)}. ${t("onb.chooseAny")}`} required>
        <div data-help-areas data-neutral={rec.neutral ? "1" : "0"}>
          <Chips options={shown} value={value.help} onChange={(x) => onChange({ ...value, help: x })} />
        </div>
        {(hiddenCount > 0 || showAll) && (
          <button type="button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}
            className="text-[13px] font-medium text-accent underline-offset-2 hover:underline focus-visible:underline">
            {showAll ? t("onb.su.showSuggested") : t("onb.su.showAll", { n: hiddenCount })}
          </button>
        )}
      </Question>
      <Question label={t("onb.su.email")} hint={t("onb.su.emailHint")} required>
        <RadioCards name={t("onb.su.email")} options={EMAIL_PROVIDERS} value={value.email} onChange={(x) => onChange({ ...value, email: x })} columns={2} />
      </Question>
    </div>
  );
}

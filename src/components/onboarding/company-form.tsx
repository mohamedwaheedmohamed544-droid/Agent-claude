"use client";

import { useState } from "react";
import { useT } from "@/components/providers";
import { Field, Input } from "@/components/ui";
import { EMAIL_PROVIDERS, FUNCTIONS, INDUSTRIES, LANGUAGES, OBJECTIVES, PROFESSIONS, SIZES, WORKSPACE_TYPE_OPTIONS, type QuickAnswers } from "@/lib/onboarding/schema";
import { recommendHelpAreas, visibleHelpAreas } from "@/lib/onboarding/recommend";
import { Chips, Question, RadioCards, useBi } from "./controls";

type Draftable = "help" | "functions" | "objectives" | "companyName" | "industryOther" | "professionOther" | "customNeeds";
export type QuickDraft = Partial<Omit<QuickAnswers, Draftable>> & {
  help: string[]; functions?: QuickAnswers["functions"]; objectives?: QuickAnswers["objectives"];
  companyName?: string; industryOther?: string; professionOther?: string; customNeeds?: string;
};
export const EMPTY_QUICK: QuickDraft = { companyName: "", country: "SA", help: [], functions: [], objectives: [] };

const isIndividual = (d: QuickDraft) => d.workspaceType === "individual";

/** Returns the i18n key of the first problem in the "about you" section, or null when it is complete. */
export function companyError(d: QuickDraft): string | null {
  if (!d.workspaceType) return "onb.su.err.workspaceType";
  if (!isIndividual(d) && !d.companyName?.trim()) return "onb.su.err.company";
  if (!d.industry) return "onb.su.err.industry";
  if (!isIndividual(d) && !d.size) return "onb.su.err.size";
  if (!d.language) return "onb.su.err.language";
  return null;
}
export function needsError(d: QuickDraft): string | null {
  if (!d.help.length && !d.customNeeds?.trim()) return "onb.su.err.help";
  return null;
}

/**
 * About the workspace (ONB-2). Adapts to the answers: individuals are not asked for a company or its size;
 * "Other" industries and professions take the customer's own words (kept as provided text, never interpreted).
 */
export function CompanyFields({ value, onChange }: { value: QuickDraft; onChange: (v: QuickDraft) => void }) {
  const { t } = useT();
  const bi = useBi();
  const individual = isIndividual(value);
  return (
    <div className="space-y-5">
      <Question label={t("onb.q.workspaceType")} required>
        <RadioCards name={t("onb.q.workspaceType")} options={WORKSPACE_TYPE_OPTIONS} value={value.workspaceType} onChange={(x) => onChange({ ...value, workspaceType: x })} columns={3} />
      </Question>
      {value.workspaceType && (
        <Field label={individual ? t("onb.q.workspaceName") : t("onb.q.companyName")}>
          <Input value={value.companyName ?? ""} onChange={(e) => onChange({ ...value, companyName: e.target.value })} maxLength={120} dir="auto" autoComplete="organization" />
        </Field>
      )}
      <Question label={individual ? t("onb.q.field") : t("onb.q.industry")} required>
        <RadioCards name={individual ? t("onb.q.field") : t("onb.q.industry")} options={INDUSTRIES} value={value.industry} onChange={(x) => onChange({ ...value, industry: x })} columns={2} />
        {value.industry === "other" && (
          <Field label={t("onb.q.industryOther")}>
            <Input value={value.industryOther ?? ""} onChange={(e) => onChange({ ...value, industryOther: e.target.value })} maxLength={120} dir="auto" />
          </Field>
        )}
      </Question>
      <Question label={t("onb.q.profession")}>
        <select aria-label={t("onb.q.profession")} value={value.profession ?? ""} onChange={(e) => onChange({ ...value, profession: e.target.value || undefined })}
          className="w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-[13px] text-fg">
          <option value="">{t("onb.q.professionNone")}</option>
          {PROFESSIONS.map((p) => <option key={p.key} value={p.key}>{bi(p.label)}</option>)}
        </select>
        {value.profession === "other" && (
          <Field label={t("onb.q.professionOther")}>
            <Input value={value.professionOther ?? ""} onChange={(e) => onChange({ ...value, professionOther: e.target.value })} maxLength={120} dir="auto" />
          </Field>
        )}
      </Question>
      {!individual && value.workspaceType && (
        <Question label={t("onb.q.size")} required>
          <RadioCards name={t("onb.q.size")} options={SIZES} value={value.size} onChange={(x) => onChange({ ...value, size: x })} columns={2} />
        </Question>
      )}
      <Question label={t("onb.q.language")} required>
        <RadioCards name={t("onb.q.language")} options={LANGUAGES} value={value.language} onChange={(x) => onChange({ ...value, language: x })} />
      </Question>
    </div>
  );
}

/**
 * What the digital team should handle. Suggestions come from the universal resolver with everything the customer has
 * said (workspace type, industry, profession, teams, objectives); every area stays one click away, and anything
 * already selected stays visible, so going back and changing an answer never drops a choice.
 */
export function NeedsFields({ value, onChange }: { value: QuickDraft; onChange: (v: QuickDraft) => void }) {
  const { t } = useT();
  const bi = useBi();
  const [showAll, setShowAll] = useState(false);
  const rec = recommendHelpAreas({
    workspaceType: value.workspaceType, industry: value.industry, size: value.size, profession: value.profession,
    functions: value.functions ?? [], objectives: value.objectives ?? [],
  });
  const { shown, hiddenCount } = visibleHelpAreas(rec, value.help, showAll);
  return (
    <div className="space-y-5">
      {!isIndividual(value) && (
        <Question label={t("onb.su.teams")} hint={t("onb.chooseAny")}>
          <div data-teams><Chips options={FUNCTIONS} value={value.functions ?? []} onChange={(x) => onChange({ ...value, functions: x })} /></div>
        </Question>
      )}
      <Question label={t("onb.su.objectives")} hint={t("onb.chooseAny")}>
        <div data-objectives><Chips options={OBJECTIVES} value={value.objectives ?? []} onChange={(x) => onChange({ ...value, objectives: x })} /></div>
      </Question>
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
      <Field label={t("onb.su.customNeeds")}>
        <textarea value={value.customNeeds ?? ""} onChange={(e) => onChange({ ...value, customNeeds: e.target.value })} maxLength={500} rows={2} dir="auto"
          className="w-full rounded-xl border border-border bg-surface px-3 py-2 text-[13px] text-fg" />
      </Field>
      <Question label={t("onb.su.email")} hint={t("onb.su.emailHint")}>
        <RadioCards name={t("onb.su.email")} options={EMAIL_PROVIDERS} value={value.email} onChange={(x) => onChange({ ...value, email: x })} columns={2} />
      </Question>
    </div>
  );
}

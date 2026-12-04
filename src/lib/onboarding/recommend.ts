/**
 * Which help areas to suggest first on the "What should your digital team handle?" step.
 *
 * Deterministic and client-safe: no model call, no network, no database. It uses only what the customer has
 * already told us in the quick sign-up (industry and size). It is a RELEVANCE ORDER, never an authorization rule:
 * every help area stays selectable ("Show all areas"), the server accepts any valid key (QuickAnswersSchema), and a
 * selected area is always shown, so nothing the customer picked can disappear when the context changes.
 *
 * When the context does not tell us anything (no industry yet, or "other"), the suggestion is neutral: general
 * coordination, internal follow-up and reporting. Sales and tenders are never assumed for every customer.
 */
import { HELP_AREAS, HELP_BY_KEY, type Bi, type HelpArea, type IndustryKey, type SizeKey } from "./schema";

export interface HelpContext { industry?: IndustryKey; size?: SizeKey }
export interface HelpRecommendation {
  /** Suggested areas, most relevant first. */
  recommended: HelpArea[];
  /** Every other area, in catalogue order. */
  more: HelpArea[];
  /** Why these are suggested (shown above the chips). */
  reason: Bi;
  /** True when the context gave no signal and the suggestion is the neutral default. */
  neutral: boolean;
}

/**
 * Suggested areas per industry, most relevant first. Every key must exist in HELP_AREAS (checked by a unit test).
 * "recruitment" is labelled "Recruitment & HR services": it covers both a recruitment agency and an internal HR
 * team, so both client recruitment ("hiring") and internal people work ("people_ops") are suggested; business
 * development stays available under "Show all areas".
 */
export const INDUSTRY_SUGGESTIONS: Record<IndustryKey, readonly string[]> = {
  consulting: ["proposals", "research", "reports", "projects", "sales", "admin"],
  agency: ["marketing", "projects", "sales", "reports", "admin"],
  technology: ["support", "projects", "reports", "marketing", "sales"],
  recruitment: ["hiring", "people_ops", "admin", "reports"],
  business_services: ["operations", "admin", "finance", "reports", "support"],
  other: ["admin", "operations", "reports", "research"],
};
export const NEUTRAL_SUGGESTIONS: readonly string[] = ["admin", "operations", "reports", "research"];

const INDUSTRY_REASON: Record<IndustryKey, Bi> = {
  consulting: { en: "Suggested for consulting and professional services", ar: "مقترحة للاستشارات والخدمات المهنية" },
  agency: { en: "Suggested for marketing and creative agencies", ar: "مقترحة لوكالات التسويق والإبداع" },
  technology: { en: "Suggested for technology and digital services", ar: "مقترحة للتقنية والخدمات الرقمية" },
  recruitment: { en: "Suggested for recruitment and HR work", ar: "مقترحة لأعمال التوظيف والموارد البشرية" },
  business_services: { en: "Suggested for business support and operations services", ar: "مقترحة لخدمات دعم الأعمال والعمليات" },
  other: { en: "General suggestions. Your industry doesn't tell us more, so pick what fits", ar: "اقتراحات عامة. قطاعك لا يحدد أكثر من ذلك، فاختر ما يناسبك" },
};
const NEUTRAL_REASON: Bi = { en: "General suggestions. Choose your industry above for more specific ones", ar: "اقتراحات عامة. اختر قطاعك أعلاه لاقتراحات أدق" };

export function recommendHelpAreas(ctx: HelpContext): HelpRecommendation {
  const keys = ctx.industry ? INDUSTRY_SUGGESTIONS[ctx.industry] : NEUTRAL_SUGGESTIONS;
  const recommended = keys.map((k) => HELP_BY_KEY.get(k)).filter((x): x is HelpArea => !!x);
  const chosen = new Set(recommended.map((h) => h.key));
  return {
    recommended,
    more: HELP_AREAS.filter((h) => !chosen.has(h.key)),
    reason: ctx.industry ? INDUSTRY_REASON[ctx.industry] : NEUTRAL_REASON,
    neutral: !ctx.industry || ctx.industry === "other",
  };
}

/**
 * The chips to render: the suggestions, plus (when collapsed) every already-selected area from "more", so a
 * selection made earlier, or under a different industry, is never hidden or dropped.
 */
export function visibleHelpAreas(rec: HelpRecommendation, selected: readonly string[], showAll: boolean): { shown: HelpArea[]; hiddenCount: number } {
  if (showAll) return { shown: [...rec.recommended, ...rec.more], hiddenCount: 0 };
  const sel = new Set(selected);
  const keptFromMore = rec.more.filter((h) => sel.has(h.key));
  return { shown: [...rec.recommended, ...keptFromMore], hiddenCount: rec.more.length - keptFromMore.length };
}

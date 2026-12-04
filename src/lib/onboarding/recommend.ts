/**
 * Which help areas to suggest first on the "What should your digital team handle?" step.
 *
 * A thin adapter over the universal resolver (src/lib/capabilities/resolve.ts): there is no per-industry table and
 * no industry branch here. Relevance comes from capability metadata (src/lib/capabilities/registry.ts) and whatever
 * the customer has already told us. It is a RELEVANCE ORDER, never an authorization rule: every area stays
 * selectable ("Show all areas"), the server accepts any valid key (QuickAnswersSchema), and a selected area is
 * always shown, so nothing the customer picked can disappear when the context changes.
 */
import { resolveCapabilities, type CapabilityContext } from "../capabilities/resolve";
import { professionFunctions } from "../capabilities/context";
import { HELP_AREAS, INDUSTRIES, type Bi, type HelpArea, type SizeKey } from "./schema";

export interface HelpContext extends Omit<CapabilityContext, "selected"> { size?: SizeKey; profession?: string }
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

const NO_CONTEXT: Bi = { en: "General suggestions. Choose your industry above for more specific ones", ar: "اقتراحات عامة. اختر قطاعك أعلاه لاقتراحات أدق" };
const OTHER_INDUSTRY: Bi = { en: "General suggestions. Your industry doesn't tell us more, so pick what fits", ar: "اقتراحات عامة. قطاعك لا يحدد أكثر من ذلك، فاختر ما يناسبك" };
const FOR_TEAMS: Bi = { en: "Suggested for your work and the teams you chose", ar: "مقترحة لعملك وللفرق التي اخترتها" };

function reasonFor(ctx: HelpContext, neutral: boolean): Bi {
  if (neutral) return ctx.industry ? OTHER_INDUSTRY : NO_CONTEXT;
  if (ctx.functions?.length || professionFunctions(ctx.profession).length) return FOR_TEAMS;
  const ind = INDUSTRIES.find((i) => i.key === ctx.industry);
  return ind ? { en: `Suggested for ${ind.label.en}`, ar: `مقترحة لقطاع ${ind.label.ar}` } : NO_CONTEXT;
}

export function recommendHelpAreas(ctx: HelpContext): HelpRecommendation {
  // Selections are deliberately not passed: chips must not jump around as the customer clicks them.
  // Profession is a lens over functions (data in PROFESSIONS), merged with the teams the customer chose.
  const functions = [...new Set([...(ctx.functions ?? []), ...professionFunctions(ctx.profession)])];
  const r = resolveCapabilities({ workspaceType: ctx.workspaceType, industry: ctx.industry, functions, objectives: ctx.objectives });
  const recommended = r.suggested.map((s) => s.capability.area);
  const chosen = new Set(recommended.map((h) => h.key));
  return { recommended, more: HELP_AREAS.filter((h) => !chosen.has(h.key)), reason: reasonFor(ctx, r.neutral), neutral: r.neutral };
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

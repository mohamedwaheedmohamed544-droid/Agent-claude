/**
 * Context → capability relevance. Deterministic, pure, client-safe: no model call, no database, no network.
 *
 * Precedence (each signal is explained in `signals`, so every recommendation can show why):
 *   1. explicit selections        — never removed, never outranked by an assumption
 *   2. business functions in use  — "which teams will use Nexus" (several may coexist)
 *   3. objectives                 — what the customer wants to achieve
 *   4. industry affinity          — a hint from CAPABILITY_META, never a restriction
 *   5. baseline                   — general usefulness, used for neutral suggestions
 *   workspace type only lowers capabilities that need an organization (e.g. hiring for an individual), unless the
 *   customer asked for them explicitly; it hides nothing.
 *
 * Nothing here is a fact about the customer and nothing is persisted: the output is a relevance ORDER for display
 * and proposals. It never grants a permission, a tool, data access or an approval exemption.
 */
import type { FunctionKey, IndustryKey, ObjectiveKey } from "../onboarding/schema";
import { CAPABILITIES, placementFor, type Capability, type WorkspaceType } from "./registry";

export interface CapabilityContext {
  workspaceType?: WorkspaceType;
  industry?: IndustryKey;
  functions?: readonly FunctionKey[];
  objectives?: readonly ObjectiveKey[];
  /** Capabilities the customer already chose. */
  selected?: readonly string[];
}

export type Signal =
  | { kind: "selected" } | { kind: "function"; key: FunctionKey } | { kind: "objective"; key: ObjectiveKey }
  | { kind: "industry"; key: IndustryKey; affinity: number } | { kind: "baseline" } | { kind: "not_for_workspace_type"; key: WorkspaceType };

export interface ScoredCapability { capability: Capability; score: number; contextual: boolean; signals: Signal[] }

export const WEIGHTS = { selected: 100, function: 10, objective: 4, industry: 5, baseline: 1, wrongWorkspaceType: -6 } as const;
/** Most suggestions shown before "Show all". Explicit functions and selections are never cut by it. */
export const MAX_SUGGESTED = 6;
/** Below this baseline a capability is not a neutral suggestion. */
export const NEUTRAL_BASELINE = 0.5;

/** True when the context says something specific about the customer ("other" industry alone says nothing). */
export function hasContext(ctx: CapabilityContext): boolean {
  return Boolean((ctx.industry && ctx.industry !== "other") || ctx.functions?.length || ctx.objectives?.length || ctx.selected?.length);
}

const uniq = <T,>(xs: readonly T[] | undefined): T[] => [...new Set(xs ?? [])];

export function scoreCapability(c: Capability, ctx: CapabilityContext): ScoredCapability {
  const signals: Signal[] = [];
  let score = 0;
  let contextual = false;
  // Duplicated inputs count once.
  if (uniq(ctx.selected).includes(c.key)) { score += WEIGHTS.selected; signals.push({ kind: "selected" }); contextual = true; }
  // A function matches where the capability is actually placed for THIS industry, so a suggestion always matches
  // what the workforce proposal can staff (e.g. CV screening in a recruitment business = Recruitment Services, not HR).
  const placed = placementFor(c, ctx.industry);
  for (const f of uniq(ctx.functions)) if (f === placed) { score += WEIGHTS.function; signals.push({ kind: "function", key: f }); contextual = true; }
  for (const o of uniq(ctx.objectives)) if (c.meta.objectives.includes(o)) { score += WEIGHTS.objective; signals.push({ kind: "objective", key: o }); contextual = true; }
  const aff = ctx.industry ? c.meta.industries[ctx.industry] ?? 0 : 0;
  if (ctx.industry && aff > 0) { score += WEIGHTS.industry * aff; signals.push({ kind: "industry", key: ctx.industry, affinity: aff }); contextual = true; }
  score += WEIGHTS.baseline * c.meta.baseline;
  if (c.meta.baseline >= NEUTRAL_BASELINE) signals.push({ kind: "baseline" });
  // An explicit request (selection or business function) always beats the workspace-type hint.
  const explicit = signals.some((x) => x.kind === "selected" || x.kind === "function");
  if (ctx.workspaceType && !c.meta.workspaceTypes.includes(ctx.workspaceType) && !explicit) {
    score += WEIGHTS.wrongWorkspaceType; signals.push({ kind: "not_for_workspace_type", key: ctx.workspaceType });
  }
  return { capability: c, score: Math.round(score * 1000) / 1000, contextual, signals };
}

export interface Resolution {
  /** Every capability, most relevant first (ties keep catalogue order). */
  ranked: ScoredCapability[];
  /** The suggestions: contextual matches (or neutral ones when there is no context). */
  suggested: ScoredCapability[];
  neutral: boolean;
}

export function resolveCapabilities(ctx: CapabilityContext, catalogue: readonly Capability[] = CAPABILITIES): Resolution {
  let neutral = !hasContext(ctx);
  const ranked = catalogue.map((c, i) => ({ s: scoreCapability(c, ctx), i }))
    .sort((a, b) => b.s.score - a.s.score || a.i - b.i).map((x) => x.s);
  const fitsType = (s: ScoredCapability) => !s.signals.some((x) => x.kind === "not_for_workspace_type");
  const strong = (s: ScoredCapability) => s.signals.some((x) => x.kind === "selected" || x.kind === "function");
  let suggested: ScoredCapability[];
  if (neutral) {
    suggested = ranked.filter((s) => s.capability.meta.baseline >= NEUTRAL_BASELINE && fitsType(s)).slice(0, MAX_SUGGESTED);
  } else if (!(ctx.industry && ctx.industry !== "other") && !ctx.functions?.length && !ctx.objectives?.length) {
    // Only explicit selections are known: keep every selection, fill with neutral suggestions.
    const sel = ranked.filter(strong);
    const fill = ranked.filter((s) => !strong(s) && s.capability.meta.baseline >= NEUTRAL_BASELINE && fitsType(s));
    suggested = [...sel, ...fill.slice(0, Math.max(0, MAX_SUGGESTED - sel.length))];
  } else {
    const contextual = ranked.filter((s) => s.contextual && (fitsType(s) || strong(s)));
    if (!contextual.length) {
      // The context matched nothing in the registry (e.g. an industry with no affinities yet): neutral, never empty.
      neutral = true;
      suggested = ranked.filter((s) => s.capability.meta.baseline >= NEUTRAL_BASELINE && fitsType(s)).slice(0, MAX_SUGGESTED);
    } else {
      const must = contextual.filter(strong);
      suggested = [...must, ...contextual.filter((s) => !strong(s)).slice(0, Math.max(0, MAX_SUGGESTED - must.length))];
    }
  }
  return { ranked, suggested, neutral };
}

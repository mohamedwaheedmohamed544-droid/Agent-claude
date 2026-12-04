/**
 * One builder for the customer's capability context (ONB-2, UP-8), used by sign-up, the full questionnaire and,
 * later, the C-OPS context contract. It only reads what the customer said:
 *
 *   workspace type      ← identity.workspaceType (unspecified for legacy answers: no guess)
 *   industry            ← identity.industry ("other" + free text is kept as provided text, not interpreted)
 *   business functions  ← teams the customer chose, functions the full questionnaire marked internal / missing /
 *                         help, and the functions of the customer's stated profession (data in PROFESSIONS)
 *   objectives          ← business.objectives
 *
 * Nothing is inferred from email domains, size, member counts or free text (D-A1: live interpretation is off).
 */
import { PROFESSION_BY_KEY, type Answers, type FunctionKey, type PartialAnswers, type QuickAnswers } from "../onboarding/schema";
import type { CapabilityContext } from "./resolve";
import type { WorkspaceType } from "./registry";

const ACTIVE_STATUSES = new Set(["internal", "missing", "help"]);
const uniq = <T,>(xs: T[]) => [...new Set(xs)];

export function professionFunctions(profession: string | null | undefined): FunctionKey[] {
  return profession ? [...(PROFESSION_BY_KEY.get(profession)?.functions ?? [])] : [];
}

/** From quick sign-up answers (possibly incomplete while the customer is still typing). */
export function contextFromQuick(q: Partial<QuickAnswers>): CapabilityContext {
  return {
    workspaceType: q.workspaceType as WorkspaceType | undefined,
    industry: q.industry,
    functions: uniq([...(q.functions ?? []), ...professionFunctions(q.profession)]),
    objectives: q.objectives ?? [],
  };
}

/** From the full questionnaire (or expanded quick answers). */
export function contextFromAnswers(a: Answers | PartialAnswers): CapabilityContext {
  const fns = Object.entries(a.structure?.functions ?? {})
    .filter(([, v]) => v && ACTIVE_STATUSES.has((v as { status: string }).status)).map(([k]) => k as FunctionKey);
  return {
    workspaceType: a.identity?.workspaceType as WorkspaceType | undefined,
    industry: a.identity?.industry,
    functions: uniq([...fns, ...professionFunctions(a.identity?.profession)]),
    objectives: [...(a.business?.objectives ?? [])],
  };
}

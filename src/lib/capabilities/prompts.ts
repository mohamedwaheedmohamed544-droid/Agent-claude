/**
 * Suggested prompts (dashboard and chat), chosen from the capabilities the workspace actually has.
 *
 * A prompt tied to capabilities is shown only when the workforce provides one of them; neutral prompts (empty
 * `capabilities`) fill the remaining places and work with any workforce, because the orchestrator plans them.
 * A workspace with the starter workforce gets exactly the four prompts it had before (research, KPIs, RFP, leads).
 * Pure and client-safe. Texts live in the chat i18n messages (chat.prompt.<id>.title / .text, EN and AR).
 */
export interface PromptDef { id: string; capabilities: readonly string[] }

export const PROMPTS: readonly PromptDef[] = [
  { id: "research", capabilities: ["research"] },
  { id: "kpi", capabilities: ["reports", "finance", "data_upkeep"] },
  { id: "rfp", capabilities: ["proposals"] },
  { id: "leads", capabilities: ["sales"] },
  { id: "people", capabilities: ["people_ops", "hiring"] },
  { id: "support", capabilities: ["support"] },
  { id: "content", capabilities: ["marketing"] },
  { id: "project", capabilities: ["projects"] },
  { id: "meeting", capabilities: ["admin", "operations"] },
  { id: "review", capabilities: ["document_review"] },
  { id: "watch", capabilities: ["industry_watch", "market_positioning"] },
  { id: "summary", capabilities: [] },
  { id: "email", capabilities: [] },
  { id: "plan", capabilities: [] },
];
export const MAX_PROMPTS = 4;

/** `active` = the workspace's capabilities, or null when unknown (then only neutral prompts). */
export function selectPrompts(active: readonly string[] | null, max = MAX_PROMPTS): PromptDef[] {
  const has = new Set(active ?? []);
  const matching = PROMPTS.filter((p) => p.capabilities.some((c) => has.has(c)));
  const neutral = PROMPTS.filter((p) => !p.capabilities.length);
  return [...matching, ...neutral].slice(0, max);
}

/**
 * Per-agent integration access (Blueprint Phase 3): an agent may be limited to specific integrations.
 * A tool's `integration` is one provider or alternatives ("google|microsoft"); it is allowed when the agent has no
 * integration allow-list, the tool needs no integration, or at least one alternative is on the list.
 */
export function integrationAllowed(toolIntegration: string | undefined, allowlist: string[] | null | undefined): boolean {
  if (!toolIntegration || !allowlist) return true;
  return toolIntegration.split("|").some((p) => allowlist.includes(p));
}

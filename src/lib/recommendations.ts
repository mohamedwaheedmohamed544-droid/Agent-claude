const choices = [
  ["sales", "leads", "business_development", "business_development_specialist", "lead_pipeline"],
  ["proposals", "rfp", "documents", "proposal_specialist", "tender_response"],
  ["reports", "kpi", "analytics", "data_analyst", "weekly_kpi"],
  ["marketing", "content", "writing", "content_writer", "content_calendar"],
  ["research", "research", "research", "research_analyst", "source_brief"],
  ["admin", "meeting", "operations", "executive_assistant", "meeting_notes"],
  ["projects", "plan", "operations", "project_manager", "delivery"],
  ["operations", "plan", "operations", "operations_manager", "personal_plan"],
  ["finance", "finance", "analytics", "financial_analyst", "invoice_check"],
  ["hiring", "hiring", "hr", "recruiter", "interview"],
  ["support", "support", "support", "customer_support_specialist", "customer_reply"],
] as const;

const capability = {
  sales: "lead_research", proposals: "tender_analysis", reports: "data_analysis",
  marketing: "business_writing", research: "web_research", admin: "scheduling",
  projects: "task_coordination", operations: "task_coordination", finance: "financial_analysis",
  hiring: "document_analysis", support: "customer_support",
};

export function recommend(help: unknown, industry: unknown, agents: string[], covered: string[] = [], skills: string[] = []) {
  const selected = Array.isArray(help) ? help : [];
  const order = [...new Set([...selected, ...(industry === "agency" ? ["marketing"] : [])])];
  const prompts = new Set<string>();
  const templates: string[] = [];
  for (const area of order) {
    const item = choices.find(([key]) => key === area);
    if (!item) continue;
    const [, prompt, slug, template, workflow] = item;
    if (!agents.includes(slug) && !agents.includes(template) && !skills.includes(capability[item[0]])) continue;
    prompts.add(prompt);
    if (workflow && covered.includes(workflow)) templates.push(workflow);
  }
  for (const id of ["plan", "summary", "compare", "draft"]) prompts.add(id);
  return { prompts: [...prompts].slice(0, 4), templates };
}

export function rankTemplates<T extends { key: string }>(items: T[], preferred: string[]) {
  const rank = (item: T) => {
    const index = preferred.indexOf(item.key);
    return index < 0 ? preferred.length : index;
  };
  return [...items].sort((a, b) => rank(a) - rank(b));
}

export function coveredTemplates(
  catalog: { key: string; steps: { kind?: string; skill?: string }[] }[],
  skills: string[],
) {
  return catalog.filter(t => t.steps.every(step =>
    step.kind === "review" || (!!step.skill && skills.includes(step.skill))
  )).map(t => t.key);
}

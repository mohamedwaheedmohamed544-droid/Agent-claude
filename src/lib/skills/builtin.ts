/** Built-in executable skills (platform-tested; covered by tests/skills.test.ts). Data only. */
import type { SkillDefinition } from "./schema";

export interface BuiltinExecutable {
  key: string; name: string; nameAr: string; category: string; description: string;
  definition: SkillDefinition;
}

export const BUILTIN_EXECUTABLE: BuiltinExecutable[] = [
  {
    key: "requirement_extraction", name: "Requirement extraction", nameAr: "استخراج المتطلبات", category: "documents",
    description: "Turns a tender, RFP or contract text into a structured list of requirements with mandatory flags and sources.",
    definition: {
      inputs: [
        { key: "text", label: "Document text", description: "The tender / RFP / contract text (or the relevant sections).", type: "string", required: true },
        { key: "context", label: "Context", description: "Optional: what the requirements are for.", type: "string", required: false },
      ],
      outputs: [
        { key: "requirements", label: "Requirements", description: "", type: "object_list", required: true, minItems: 1,
          itemFields: [{ key: "id", label: "ID", type: "string", required: true }, { key: "requirement", label: "Requirement", type: "string", required: true },
            { key: "mandatory", label: "Mandatory", type: "boolean", required: true }, { key: "source", label: "Source reference", type: "string", required: true }] },
        { key: "summary", label: "Summary", description: "", type: "string", required: true },
        { key: "open_questions", label: "Clarification questions", description: "", type: "string_list", required: false },
      ],
      procedure: "Read the document text. Extract every distinct requirement as one item: give it a short ID (R1, R2…), restate it precisely, mark mandatory=true when the text uses must/shall/mandatory/required or equivalent Arabic (يجب، يلتزم، إلزامي), and cite the section or sentence it came from as the source. Do not invent requirements that are not in the text. Write a two-sentence summary of scope. List questions where the text is ambiguous.",
      requiredTools: [], requiredClearance: "internal",
      tests: [{ name: "Short tender clause", input: { text: "Section 3.1: The contractor must provide 24/7 support. Section 3.2: Monthly reports should be submitted in Arabic." } }],
    },
  },
  {
    key: "lead_qualification", name: "Lead qualification", nameAr: "تأهيل العملاء المحتملين", category: "business",
    description: "Scores a prospect against your criteria with reasons and a recommended next step.",
    definition: {
      inputs: [
        { key: "company", label: "Company", description: "", type: "string", required: true },
        { key: "profile", label: "What we know about them", description: "Public facts gathered by research.", type: "string", required: true },
        { key: "criteria", label: "Qualification criteria", description: "", type: "string_list", required: true, minItems: 1 },
      ],
      outputs: [
        { key: "score", label: "Fit score (0-100)", description: "", type: "number", required: true },
        { key: "fit", label: "Fit", description: "", type: "string", required: true, options: ["strong", "possible", "weak"] },
        { key: "reasons", label: "Reasons", description: "", type: "string_list", required: true, minItems: 2 },
        { key: "next_step", label: "Recommended next step", description: "", type: "string", required: true },
      ],
      procedure: "Assess the company against each criterion using only the provided profile. Give a 0-100 fit score, classify fit as strong (≥70), possible (40-69) or weak (<40), list at least two concrete reasons tied to criteria, and recommend one next step. If information is missing for a criterion, say so in the reasons instead of assuming.",
      requiredTools: [], requiredClearance: "internal",
      tests: [{ name: "Riyadh logistics firm", input: { company: "Example Logistics", profile: "Riyadh-based, 200 staff, expanding to Jeddah, uses spreadsheets for fleet tracking.", criteria: ["Saudi-based", "50+ employees", "Needs operations software"] } }],
    },
  },
  {
    key: "kpi_digest", name: "KPI digest", nameAr: "ملخص مؤشرات الأداء", category: "analytics",
    description: "Turns KPI figures for a period into highlights, risks and recommended actions.",
    definition: {
      inputs: [
        { key: "period", label: "Period", description: "", type: "string", required: true },
        { key: "metrics", label: "Metrics", description: "", type: "object_list", required: true, minItems: 1,
          itemFields: [{ key: "name", label: "Name", type: "string", required: true }, { key: "current", label: "Current", type: "number", required: true }, { key: "previous", label: "Previous", type: "number", required: true }] },
      ],
      outputs: [
        { key: "highlights", label: "Highlights", description: "", type: "string_list", required: true, minItems: 1 },
        { key: "risks", label: "Risks", description: "", type: "string_list", required: false },
        { key: "actions", label: "Recommended actions", description: "", type: "string_list", required: true, minItems: 1 },
      ],
      procedure: "For each metric compute the change from previous to current (absolute and %), using only the given numbers. Highlight the most significant improvements, flag declines or anomalies as risks, and recommend specific actions. Quote the figures you rely on; never estimate numbers that were not provided.",
      requiredTools: [], requiredClearance: "internal",
      tests: [{ name: "Two metrics", input: { period: "Week 48", metrics: [{ name: "Revenue (SAR k)", current: 420, previous: 380 }, { name: "Open tickets", current: 31, previous: 22 }] } }],
    },
  },
];

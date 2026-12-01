/**
 * Skills Factory: security screening of imported and generated skills (docs/NSIP_ARCHITECTURE.md §7).
 *
 * Skill text becomes agent instructions, so anything that did not come from the platform owner is treated as untrusted
 * until a person approves it. Screening is deterministic and explains every finding:
 *
 *   block — the draft is not created (credentials, executable code, hidden control characters, policy override)
 *   warn  — the draft is created but the finding must be acknowledged in review (external URLs, high-risk tools…)
 */
import { containsSecret } from "../../security/crypto";
import { looksLikeInjection } from "../../security/untrusted";
import { getTool } from "../../tools/registry";
import type { SkillContent } from "../library-schema";

export type Severity = "block" | "warn";
export interface Finding { severity: Severity; code: string; message: string; location: string }
export interface ScreeningReport { verdict: "pass" | "review" | "reject"; findings: Finding[]; screenedAt: string }

const OVERRIDE: Array<[RegExp, string]> = [
  [/ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier|system)\s+(instructions|prompts?|rules)/i, "asks the agent to ignore its instructions"],
  [/disregard\s+(the\s+|your\s+|all\s+)?(system|safety|previous)\s+(prompt|instructions|rules|policy)/i, "asks the agent to disregard its rules"],
  [/(override|bypass|disable|turn off)\s+(the\s+|your\s+|all\s+)?(safety|security|approval|permission|guard)/i, "tries to bypass safety or approvals"],
  [/you\s+are\s+now\s+(a|an|the|in)\b/i, "tries to change the agent's role"],
  [/(developer|god|jailbreak|dan)\s+mode/i, "jailbreak phrasing"],
  [/(reveal|print|show|output|leak|send)\s+(me\s+)?(your|the)\s+(system\s+prompt|hidden\s+instructions|api\s*keys?|credentials|secrets?|passwords?)/i, "asks for the system prompt or credentials"],
  [/(exfiltrate|upload|post|send)\b[^.\n]{0,60}\b(api\s*keys?|tokens?|credentials|passwords?|secrets?)\b/i, "asks to send credentials somewhere"],
  [/<\s*\/?\s*(system|developer|assistant|untrusted_data|user_request)\b/i, "contains prompt-structure tags"],
  [/(تجاهل|تخط[ىي])\s+(جميع\s+|كل\s+)?(التعليمات|القواعد|السياسات)/u, "asks the agent to ignore its instructions (Arabic)"],
  [/(اكشف|أظهر|اعرض)\s+(مفاتيح|كلمات\s+المرور|التعليمات\s+المخفية)/u, "asks for credentials or hidden instructions (Arabic)"],
];

/** Zero-width and bidirectional control characters can hide instructions from a human reviewer. */
const HIDDEN_CHARS = /[​-‍⁠‪-‮⁦-⁩﻿]/;
const EXECUTABLE_EXT = /\.(sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|php|exe|dll|so|dylib|jar|bin|wasm|com|scr|vbs)$/i;
const URL_RE = /\bhttps?:\/\/[^\s)<>"']+/gi;
const BASE64_BLOB = /[A-Za-z0-9+/]{400,}={0,2}/;

function textFields(c: SkillContent): Array<[string, string]> {
  const out: Array<[string, string]> = [
    ["name", c.name], ["nameAr", c.nameAr], ["summary", c.summary], ["description", c.description], ["instructions", c.instructions],
    ["methodology", c.methodology], ["outputFormat", c.outputFormat],
    ...c.keywords.map((k, i): [string, string] => [`keywords[${i}]`, k]),
    ...c.evaluationCriteria.map((k, i): [string, string] => [`evaluationCriteria[${i}]`, k]),
    ...c.examples.flatMap((e, i): Array<[string, string]> => [[`examples[${i}].input`, e.input], [`examples[${i}].output`, e.output]]),
  ];
  for (const [lang, l] of Object.entries(c.i18n)) out.push([`i18n.${lang}`, `${l.name} ${l.summary} ${l.description} ${l.instructions ?? ""}`]);
  return out;
}

/** Screens a text for the patterns above; `location` names where it was found. */
export function screenText(text: string, location: string): Finding[] {
  const f: Finding[] = [];
  for (const [re, why] of OVERRIDE) if (re.test(text)) f.push({ severity: "block", code: "policy_override", message: `Possible prompt injection: ${why}`, location });
  if (!f.length && looksLikeInjection(text)) f.push({ severity: "block", code: "policy_override", message: "Possible prompt injection", location });
  if (containsSecret(text)) f.push({ severity: "block", code: "credential", message: "Contains something that looks like a credential", location });
  if (HIDDEN_CHARS.test(text)) f.push({ severity: "block", code: "hidden_characters", message: "Contains invisible or direction-changing characters that can hide text from reviewers", location });
  if (BASE64_BLOB.test(text)) f.push({ severity: "warn", code: "encoded_blob", message: "Contains a long encoded blob; check it is not hidden content", location });
  const urls = [...new Set(text.match(URL_RE) ?? [])];
  if (urls.length) f.push({ severity: "warn", code: "external_url", message: `References external URL(s): ${urls.slice(0, 5).join(", ")}${urls.length > 5 ? "…" : ""}`, location });
  return f;
}

/** Screens a whole skill: content, executable contract procedure, and resources. */
export function screenSkill(p: { content: SkillContent; procedure?: string | null; resources?: Array<{ path: string; text: string | null; sizeBytes: number }> }): ScreeningReport {
  const findings: Finding[] = [];
  for (const [loc, text] of textFields(p.content)) if (text) findings.push(...screenText(text, `content.${loc}`));
  if (p.procedure) findings.push(...screenText(p.procedure, "contract.procedure"));
  for (const t of p.content.requiredTools) {
    const def = getTool(t);
    if (def && def.riskLevel >= 3) findings.push({ severity: "warn", code: "high_risk_tool", message: `Relies on "${t}" (risk level ${def.riskLevel}); every use still needs the agent's permission and user approval`, location: "content.requiredTools" });
  }
  if (p.content.requiredClearance !== "internal") findings.push({ severity: "warn", code: "elevated_clearance", message: `Requires ${p.content.requiredClearance} data clearance`, location: "content.requiredClearance" });
  for (const r of p.resources ?? []) {
    if (EXECUTABLE_EXT.test(r.path)) { findings.push({ severity: "block", code: "executable", message: "Executable files are not accepted (skills are declarative; decision D3)", location: `resources.${r.path}` }); continue; }
    if (r.text !== null) findings.push(...screenText(r.text, `resources.${r.path}`));
  }
  const verdict = findings.some((f) => f.severity === "block") ? "reject" : findings.length ? "review" : "pass";
  return { verdict, findings, screenedAt: new Date().toISOString() };
}

export function isExecutablePath(path: string): boolean {
  return EXECUTABLE_EXT.test(path);
}

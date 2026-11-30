/**
 * Model capability registry: which models can execute tool calls and which support native structured output
 * (JSON-schema-constrained replies). The router uses it to exclude models that cannot serve a request before any
 * call is made (see router.ts).
 *
 * Sources (verify and update when providers change):
 *  - Anthropic: every Claude model supports tool use. Native structured outputs (`output_config.format`) are
 *    documented for Claude Fable 5 / 5.1 / 5.2, Mythos 5 / 5.1 / 5.2, Opus 5.5, Opus 5, Opus 4.8, Sonnet 5.5,
 *    Sonnet 5, Haiku 5.5, Haiku 4.5 and the legacy Opus 4.5 / 4.1. Claude models not on that list are recorded with
 *    structured output *unknown*, not false, and are not chosen when structured output is required.
 *  - OpenAI: function calling and Structured Outputs (`response_format: json_schema`) on the GPT-5 family, GPT-4.1,
 *    GPT-4o (and mini variants) and the o1 / o3 / o3-mini / o4-mini reasoning models. o1-mini and o1-preview support
 *    neither. GPT-4 Turbo and GPT-3.5 Turbo support function calling but only JSON mode, not schema-constrained output.
 *  - Google: function calling and `responseSchema` on Gemini 2.5 Pro / Flash / Flash-Lite and Gemini 2.0 Flash.
 *
 * A model that matches no rule has unknown capabilities: it may serve requests that need neither capability, but is
 * never chosen for one that needs tools or structured output. Operators can add or correct entries without a code
 * change through NEXUS_MODEL_CAPABILITIES, a JSON object of model-id prefix → { "tools": bool, "structured": bool }.
 */
/** true = supported, false = not supported, null = not known (treated as unavailable when required). */
export interface ModelCapabilities { tools: boolean | null; structured: boolean | null }

/** Prefix rules; the longest matching prefix wins, so specific exceptions sit beside their family rule. */
const RULES: Array<[prefix: string, caps: ModelCapabilities]> = [
  // Anthropic — tool use on every Claude model; structured outputs only where documented.
  ["claude-", { tools: true, structured: null }],
  ["claude-fable-5", { tools: true, structured: true }],      // covers 5, 5-1, 5-2
  ["claude-mythos-5", { tools: true, structured: true }],
  ["claude-opus-5", { tools: true, structured: true }],       // covers 5, 5-5
  ["claude-sonnet-5", { tools: true, structured: true }],     // covers 5, 5-5
  ["claude-haiku-5-5", { tools: true, structured: true }],
  ["claude-opus-4-8", { tools: true, structured: true }],
  ["claude-haiku-4-5", { tools: true, structured: true }],
  ["claude-opus-4-5", { tools: true, structured: true }],
  ["claude-opus-4-1", { tools: true, structured: true }],
  // OpenAI
  ["gpt-5", { tools: true, structured: true }],               // gpt-5, gpt-5-mini, gpt-5-nano, dated snapshots
  ["gpt-4.1", { tools: true, structured: true }],
  ["gpt-4o", { tools: true, structured: true }],
  ["gpt-4-turbo", { tools: true, structured: false }],
  ["gpt-3.5-turbo", { tools: true, structured: false }],
  ["o4-mini", { tools: true, structured: true }],
  ["o3", { tools: true, structured: true }],                  // o3, o3-mini, o3-pro
  ["o1", { tools: true, structured: true }],
  ["o1-mini", { tools: false, structured: false }],
  ["o1-preview", { tools: false, structured: false }],
  // Google
  ["gemini-2.5-pro", { tools: true, structured: true }],
  ["gemini-2.5-flash", { tools: true, structured: true }],    // includes flash-lite
  ["gemini-2.0-flash", { tools: true, structured: true }],
  ["gemini-2.0-flash-lite", { tools: null, structured: true }],
  // Non-chat variants: never route agent work to them.
  ["gemini-2.5-flash-image", { tools: false, structured: false }],
  ["gemini-2.5-flash-preview-tts", { tools: false, structured: false }],
  ["gpt-4o-audio", { tools: null, structured: null }],
  ["gpt-4o-realtime", { tools: null, structured: null }],
];

const UNKNOWN: ModelCapabilities = { tools: null, structured: null };

/**
 * Override prefixes must name a model family or model: 3–100 characters, starting with a letter or digit, then letters,
 * digits and . _ - : / @ only. This rejects "" and whitespace (which would match every model and grant capabilities
 * to unknown models) and other junk.
 */
const PREFIX_RE = /^[a-z0-9][a-z0-9._:/@-]{2,99}$/i;

/**
 * Parses NEXUS_MODEL_CAPABILITIES. Only well-formed entries are kept: a valid prefix mapped to an object whose keys are
 * limited to "tools" and "structured", each a boolean or null, with at least one key present. Invalid entries are
 * dropped individually; malformed JSON or a non-object root drops everything. Nothing invalid can widen capabilities.
 */
export function parseCapabilityOverrides(raw: string | undefined): { entries: Array<[string, ModelCapabilities]>; rejected: number } {
  if (!raw || !raw.trim()) return { entries: [], rejected: 0 };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { entries: [], rejected: 1 }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { entries: [], rejected: 1 };
  const entries: Array<[string, ModelCapabilities]> = [];
  let rejected = 0;
  for (const [prefix, value] of Object.entries(parsed as Record<string, unknown>)) {
    const v = value as Record<string, unknown> | null;
    const keys = v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v) : null;
    const okValue = (x: unknown) => x === undefined || x === null || typeof x === "boolean";
    const valid = PREFIX_RE.test(prefix) && keys !== null && keys.length > 0
      && keys.every((k) => k === "tools" || k === "structured") && okValue(v!.tools) && okValue(v!.structured);
    if (!valid) { rejected++; continue; }
    entries.push([prefix, {
      tools: typeof v!.tools === "boolean" ? v!.tools : null,
      structured: typeof v!.structured === "boolean" ? v!.structured : null,
    }]);
  }
  return { entries, rejected };
}

let warnedFor: string | null = null;
function overrides(env: Record<string, string | undefined>): Array<[string, ModelCapabilities]> {
  const raw = env.NEXUS_MODEL_CAPABILITIES;
  const { entries, rejected } = parseCapabilityOverrides(raw);
  if (rejected && warnedFor !== raw) {
    warnedFor = raw ?? null;
    console.warn(`[ai] NEXUS_MODEL_CAPABILITIES: ignored ${rejected} invalid entr${rejected === 1 ? "y" : "ies"} (see capabilities.ts for the format)`);
  }
  return entries;
}

/** Capabilities of a model id. Overrides win over built-in rules at equal prefix length. */
export function modelCapabilities(model: string, env: Record<string, string | undefined> = process.env): ModelCapabilities {
  if (!model) return UNKNOWN;
  const id = model.toLowerCase();
  let best: { len: number; caps: ModelCapabilities } | null = null;
  for (const [prefix, caps] of [...RULES, ...overrides(env)]) {
    if (id.startsWith(prefix.toLowerCase()) && (!best || prefix.length >= best.len)) best = { len: prefix.length, caps };
  }
  return best?.caps ?? UNKNOWN;
}

export interface CapabilityNeeds { needsTools?: boolean; needsStructured?: boolean }

/** Why a model cannot serve a request (null = it can). Unknown support counts as unavailable when required. */
export function capabilityGap(model: string, needs: CapabilityNeeds, env?: Record<string, string | undefined>): string | null {
  const c = modelCapabilities(model, env);
  const missing: string[] = [];
  if (needs.needsTools && c.tools !== true) missing.push(c.tools === false ? "does not support tool calls" : "tool-call support is unknown");
  if (needs.needsStructured && c.structured !== true) missing.push(c.structured === false ? "does not support structured output" : "structured-output support is unknown");
  return missing.length ? `${model} ${missing.join(" and ")}` : null;
}


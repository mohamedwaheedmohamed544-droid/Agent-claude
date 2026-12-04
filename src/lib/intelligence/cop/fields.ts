/**
 * The registry boundary (§5.6, P1-D22). Each artifact owns exactly one question:
 * - FIELD_REGISTRY: which class each public leaf path belongs to (one entry per public leaf, classes only);
 * - PUBLIC_PATH_MAP: where each public leaf comes from (exactly one source per leaf, no implicit mappings);
 * - INTERNAL_ONLY: the deny-list of internal sources that must never be public.
 * Both are validated when this module loads; any violation throws (fail closed, §5.6.3).
 */
import type { z } from "zod";
import { FACT_KEYS } from "./facts-schema";
import { ATTRIBUTE_KEYS, type AttributeKey, CopProfileSchema, CopResponseSchema, CopVersionsResponseSchema } from "./schema";
import { CLASSES, type CopClass } from "./types";

// ---------------------------------------------------------------------------------------------------------------------
// Path grammar (§5.6.2):  path := segment ('.' segment)* ; segment := name | name '[]' ; name := [a-zA-Z][a-zA-Z0-9_]*
// ---------------------------------------------------------------------------------------------------------------------
const PATH_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\[\])?(\.[a-zA-Z][a-zA-Z0-9_]*(\[\])?)*$/;
export function isValidPath(p: string): boolean {
  return PATH_RE.test(p);
}

export class RegistryError extends Error {}

export type Registry = Readonly<Record<string, CopClass>>;

/** Validates registry entries (§5.6.3 rule 1) and returns a frozen registry. Throws on any violation. */
export function defineRegistry(entries: ReadonlyArray<readonly [string, CopClass]>): Registry {
  const out: Record<string, CopClass> = Object.create(null);
  for (const [path, cls] of entries) {
    if (!isValidPath(path)) throw new RegistryError(`invalid path: ${path}`);
    if (path in out) throw new RegistryError(`duplicate path: ${path}`);
    if (!(CLASSES as readonly string[]).includes(cls)) throw new RegistryError(`unknown class ${String(cls)} for ${path}`);
    out[path] = cls;
  }
  const paths = Object.keys(out).sort();
  for (const a of paths) {
    for (const b of paths) {
      if (a !== b && (b.startsWith(`${a}.`) || b.startsWith(`${a}[]`))) throw new RegistryError(`leaf/prefix conflict: ${a} and ${b}`);
    }
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------------------------------------------------
// Schema walking (PM1, PM14): the set of leaf paths of a zod schema. z.record and unions are refused.
// ---------------------------------------------------------------------------------------------------------------------
type Def = { type: string; shape?: Record<string, z.ZodType>; element?: z.ZodType; innerType?: z.ZodType; out?: z.ZodType };
const defOf = (s: z.ZodType) => (s as unknown as { _zod: { def: Def } })._zod.def;
const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "nonoptional", "readonly", "catch"]);

export function schemaLeafPaths(schema: z.ZodType, prefix = ""): string[] {
  const def = defOf(schema);
  if (WRAPPERS.has(def.type)) return schemaLeafPaths(def.innerType!, prefix);
  if (def.type === "pipe") return schemaLeafPaths(def.out!, prefix);
  if (def.type === "record" || def.type === "map") throw new RegistryError(`dynamic keys are not allowed in public schemas (${prefix || "<root>"})`);
  if (def.type === "union" || def.type === "intersection") throw new RegistryError(`unions are not allowed in public schemas (${prefix || "<root>"})`);
  if (def.type === "object") {
    return Object.entries(def.shape!).flatMap(([k, v]) => schemaLeafPaths(v, prefix ? `${prefix}.${k}` : k));
  }
  if (def.type === "array") return schemaLeafPaths(def.element!, `${prefix}[]`);
  if (!prefix) throw new RegistryError("a schema root must be an object");
  return [prefix];
}

// ---------------------------------------------------------------------------------------------------------------------
// Classes of the profile attributes (§5.2) and of the envelope fields (§5.3, rendering of §5.7.3).
// ---------------------------------------------------------------------------------------------------------------------
export const ATTRIBUTE_CLASS: Readonly<Record<AttributeKey, CopClass>> = {
  workspaceContext: "A", industry: "A", language: "A", country: "A", timezone: "A", focusAreas: "A", completeness: "A",
  functions: "B", tasks: "B", objectives: "B", priorities: "B", organizationSize: "B",
  offerings: "BT", targetCustomers: "BT",
  connectedIntegrations: "C", departments: "C", memberCount: "C", organizationLinked: "C", systems: "C",
  sensitiveData: "D",
};

/** Value leaves below `value`, declared here (not derived from the schema) so that PM1 is a real comparison. */
const VALUE_LEAVES: Readonly<Record<AttributeKey, ReadonlyArray<readonly [string, CopClass?]>>> = {
  workspaceContext: [["value"]], industry: [["value.key"], ["value.detail", "BT"]], language: [["value"]], country: [["value"]],
  timezone: [["value"]], focusAreas: [["value[]"]], completeness: [["value"]],
  functions: [["value[].key"], ["value[].status"]], tasks: [["value[]"]], objectives: [["value[]"]], priorities: [["value[]"]],
  organizationSize: [["value"]], offerings: [["value[]"]], targetCustomers: [["value"]],
  connectedIntegrations: [["value[]"]], departments: [["value[]"]], memberCount: [["value"]], organizationLinked: [["value"]],
  systems: [["value[].category"], ["value[].tool"], ["value[].origin"]], sensitiveData: [["value[]"]],
};

/** Envelope leaves of one attribute, with their classes. `prefix` is e.g. "profile.industry". */
function attributeEntries(attr: AttributeKey, prefix: string): Array<[string, CopClass]> {
  const cls = ATTRIBUTE_CLASS[attr];
  return [
    ...VALUE_LEAVES[attr].map(([leaf, c]) => [`${prefix}.${leaf}`, c ?? cls] as [string, CopClass]),
    [`${prefix}.origin`, cls],
    // The confidence of a class A field is class B (§5.3); otherwise it has the attribute's class.
    [`${prefix}.confidence`, cls === "A" ? "B" : cls],
    [`${prefix}.source`, "E"],
    [`${prefix}.updatedAt`, "E"],
  ];
}

const FACT_VALUE_LEAVES: ReadonlyArray<readonly [string, CopClass]> = [
  ["workspaceContext", "A"], ["country", "A"], ["timezone", "A"], ["language", "A"], ["industry.key", "A"], ["industry.detail", "BT"],
  ["organizationSize", "B"],
];
const FACT_META_LEAVES = ["state", "revision", "changedAt", "changedBy.id", "changedBy.name", "changedByRole", "changedVia", "actorStatus", "currentRole"] as const;

const REGISTRY_ENTRIES: Array<[string, CopClass]> = [
  ...ATTRIBUTE_KEYS.flatMap((a) => attributeEntries(a, `profile.${a}`)),
  ["needsConfirmation[]", "E"],
  ["facts[].key", "A"],
  ...FACT_VALUE_LEAVES.map(([l, c]) => [`facts[].${l}`, c] as [string, CopClass]),
  ...FACT_META_LEAVES.map((l) => [`facts[].${l}`, "E"] as [string, CopClass]),
  ...(["version", "engine", "schemaVersion", "computedAt", "persisted", "stale", "compatibility"] as const).map((l) => [`meta.${l}`, "F"] as [string, CopClass]),
  ["meta.refreshStatus", "OPS"],
  ["meta.conditions[]", "OPS"],
  // Versions response (GET …/versions). The route itself requires class F (§5.7.5 rule e); each diff leaf has the class
  // of the profile leaf it shows, so diffs are filtered by class (§5.3 notes, §5.7.3).
  ["versions[].version", "F"], ["versions[].reason", "F"], ["versions[].createdAt", "F"],
  ...ATTRIBUTE_KEYS.flatMap((a) => [...attributeEntries(a, `versions[].diff.before.${a}`), ...attributeEntries(a, `versions[].diff.after.${a}`)]),
];

export const FIELD_REGISTRY: Registry = defineRegistry(REGISTRY_ENTRIES);

// ---------------------------------------------------------------------------------------------------------------------
// Sources (§5.6.1). A source is "<kind>:<path>":
//   profile:<path in CopProfileSchema>   stored payload
//   facts:<column>[@<key>]               Facts row column (value split by key)
//   row:<column>                         profile row column (non-tuple)
//   version:<column>                     profile version row column
//   diff:<before|after>.<path>           diffCop output over two stored payloads
//   computed:<name>                      a named computed value
// ---------------------------------------------------------------------------------------------------------------------
export const COMPUTED = ["actorStatus", "currentRole", "refreshStatus", "conditions", "needsConfirmation", "persisted", "stale", "compatibility", "actorName"] as const;

/** Internal sources that must never be public (§5.6.1). */
export const INTERNAL_ONLY: ReadonlySet<string> = new Set([
  ...["workspace_id", "state", "attempts", "next_attempt_at", "last_error", "reason", "lease_token", "lease_expires_at", "newest_request_seq",
    "claimed_seq", "created_at", "updated_at"].map((c) => `queue:${c}`),
  "row:inputs_hash", "row:hash", "row:schema_version", "row:engine_version", "row:fingerprint_version",
]);

/** JSON key names that betray internal data if they ever appear in a response (checked after serialization). */
export const INTERNAL_KEY_NAMES: ReadonlySet<string> = new Set([
  "inputs_hash", "hash", "schema_version", "engine_version", "fingerprint_version", "attempts", "next_attempt_at", "last_error",
  "lease_token", "lease_expires_at", "newest_request_seq", "claimed_seq", "workspace_id",
]);

function profileSources(attr: AttributeKey, prefix: string, srcPrefix: string): Array<[string, string]> {
  return attributeEntries(attr, prefix).map(([p]) => [p, `${srcPrefix}${p.slice(prefix.length - attr.length)}`]);
}

const PATH_MAP_ENTRIES: Array<[string, string]> = [
  ...ATTRIBUTE_KEYS.flatMap((a) => profileSources(a, `profile.${a}`, "profile:attributes.")),
  ["needsConfirmation[]", "computed:needsConfirmation"],
  ["facts[].key", "facts:key"],
  ...FACT_VALUE_LEAVES.map(([l]) => {
    const [k, sub] = l.split(".");
    return [`facts[].${l}`, `facts:value@${k}${sub ? `.${sub}` : ""}`] as [string, string];
  }),
  ["facts[].state", "facts:state"], ["facts[].revision", "facts:revision"], ["facts[].changedAt", "facts:changed_at"],
  ["facts[].changedBy.id", "facts:changed_by"], ["facts[].changedBy.name", "computed:actorName"],
  ["facts[].changedByRole", "facts:changed_by_role"], ["facts[].changedVia", "facts:changed_via"],
  ["facts[].actorStatus", "computed:actorStatus"], ["facts[].currentRole", "computed:currentRole"],
  ["meta.version", "row:version"], ["meta.engine", "profile:engine"], ["meta.schemaVersion", "profile:schemaVersion"],
  ["meta.computedAt", "profile:computedAt"], ["meta.persisted", "computed:persisted"], ["meta.stale", "computed:stale"],
  ["meta.compatibility", "computed:compatibility"], ["meta.refreshStatus", "computed:refreshStatus"], ["meta.conditions[]", "computed:conditions"],
  ["versions[].version", "version:version"], ["versions[].reason", "version:reason"], ["versions[].createdAt", "version:created_at"],
  ...ATTRIBUTE_KEYS.flatMap((a) => [
    ...profileSources(a, `versions[].diff.before.${a}`, "diff:before.attributes."),
    ...profileSources(a, `versions[].diff.after.${a}`, "diff:after.attributes."),
  ]),
];

export type PathMap = Readonly<Record<string, string>>;

/** Validates PUBLIC_PATH_MAP (§5.6.3 rule 2) against the registry, the public schema leaves and INTERNAL_ONLY. */
export function definePathMap(entries: ReadonlyArray<readonly [string, string]>, registry: Registry, publicLeaves: ReadonlySet<string>, internal = INTERNAL_ONLY): PathMap {
  const out: Record<string, string> = Object.create(null);
  const seenSources = new Map<string, string>();
  for (const [path, source] of entries) {
    if (path in out) throw new RegistryError(`public leaf has more than one source: ${path}`);
    if (!(path in registry)) throw new RegistryError(`public path has no registry entry: ${path}`);
    if (!publicLeaves.has(path)) throw new RegistryError(`public path has no schema leaf: ${path}`);
    if (internal.has(source)) throw new RegistryError(`source is internal-only: ${source} (for ${path})`);
    const kind = source.split(":")[0];
    if (!["profile", "facts", "row", "version", "diff", "computed"].includes(kind)) throw new RegistryError(`unknown source kind: ${source}`);
    if (kind === "computed" && !(COMPUTED as readonly string[]).includes(source.slice(9))) throw new RegistryError(`unknown computed value: ${source}`);
    const dup = seenSources.get(source);
    if (dup) throw new RegistryError(`duplicate source ${source} for ${dup} and ${path}`);
    seenSources.set(source, path);
    out[path] = source;
  }
  for (const leaf of publicLeaves) if (!(leaf in out)) throw new RegistryError(`public leaf has no source: ${leaf}`);
  return Object.freeze(out);
}

export const PUBLIC_LEAVES: ReadonlySet<string> = new Set([...schemaLeafPaths(CopResponseSchema), ...schemaLeafPaths(CopVersionsResponseSchema)]);
export const PUBLIC_PATH_MAP: PathMap = definePathMap(PATH_MAP_ENTRIES, FIELD_REGISTRY, PUBLIC_LEAVES);

/** Internal leaves of the stored payload (PM2): each is a PUBLIC_PATH_MAP source or INTERNAL_ONLY. */
export const INTERNAL_PROFILE_LEAVES: readonly string[] = schemaLeafPaths(CopProfileSchema);

export { FACT_KEYS };

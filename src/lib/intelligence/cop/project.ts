/**
 * The generic fail-closed projector (§5.6.3). Every response that carries COP data goes through projectCop for the
 * caller's access kind (§5.6.5).
 *
 * 1. Strict-parse the admin-shape input: any unknown field anywhere → 500 cop_projection_error, no partial data.
 * 2. Walk the input; keep a leaf only if its registry class is allowed for the kind. Non-plain objects (class instances,
 *    Dates, anything with toJSON) are refused, so serialization cannot introduce keys.
 * 3. Serialize, parse back and walk again (assertSerialized): every leaf registered and allowed, no internal key.
 * Logs carry paths only, never values.
 */
import type { z } from "zod";
import { AppError } from "@/lib/errors";
import { type ClassPolicy, CLASS_POLICY, allowed } from "./access";
import { FIELD_REGISTRY, INTERNAL_KEY_NAMES, type Registry } from "./fields";
import { CopResponseSchema } from "./schema";
import type { Kind } from "./types";

export class CopProjectionError extends AppError {
  constructor(public readonly paths: string[]) {
    super(500, "cop_projection_error", "The profile could not be returned.");
  }
}

export interface ProjectionAccess { kind: Kind; policy?: ClassPolicy }
export interface ProjectOptions { schema?: z.ZodType; registry?: Registry; log?: (event: string, data: { paths: string[] }) => void }

const defaultLog = (event: string, data: { paths: string[] }) => console.error(JSON.stringify({ event, ...data }));

function fail(paths: string[], log: ProjectOptions["log"]): never {
  (log ?? defaultLog)("cop.projection_error", { paths: paths.slice(0, 20) });
  throw new CopProjectionError(paths);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return (proto === Object.prototype || proto === null) && !("toJSON" in (v as object));
}

const join = (base: string, key: string) => (base ? `${base}.${key}` : key);

interface Ctx { registry: Registry; keep: (path: string, isNull?: boolean) => boolean | "unknown"; bad: string[]; below: Map<string, boolean> }

/** True if the kind may see at least one registered leaf under an array path (an authorized empty array stays []). */
function anyAllowedBelow(arrayPath: string, ctx: Ctx): boolean {
  let r = ctx.below.get(arrayPath);
  if (r === undefined) {
    r = Object.keys(ctx.registry).some((p) => (p === arrayPath || p.startsWith(`${arrayPath}.`) || p.startsWith(`${arrayPath}[]`)) && ctx.keep(p) === true);
    ctx.below.set(arrayPath, r);
  }
  return r;
}

function walk(node: unknown, path: string, ctx: Ctx): unknown {
  if (Array.isArray(node)) {
    const p = `${path}[]`;
    if (node.length === 0) return anyAllowedBelow(p, ctx) ? [] : undefined;
    const out = node.map((el) => walk(el, p, ctx)).filter((v) => v !== undefined);
    // Elements with no authorized leaves are dropped; an array left with none is dropped.
    return out.length ? out : undefined;
  }
  if (node !== null && typeof node === "object") {
    if (!isPlainObject(node)) {
      ctx.bad.push(path || "<root>");
      return undefined;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (v === undefined) continue;
      const r = walk(v, join(path, k), ctx);
      if (r !== undefined) out[k] = r;
    }
    return Object.keys(out).length || !path ? out : undefined;
  }
  const verdict = ctx.keep(path, node === null);
  if (verdict === "unknown") {
    ctx.bad.push(path);
    return undefined;
  }
  return verdict ? node : undefined;
}

/**
 * Verdict for a primitive (or null) at a path. A registered leaf follows its class. A null where the schema has a
 * nullable object (e.g. profile.industry.value) is a container: it is kept only if the kind may see at least one
 * leaf beneath it, so a null never reveals a field the kind cannot see. Anything else is unknown.
 */
export function pathVerdict(path: string, access: ProjectionAccess, registry: Registry = FIELD_REGISTRY, isNull = false): boolean | "unknown" {
  const policy = access.policy ?? CLASS_POLICY;
  const cls = registry[path];
  if (cls) return allowed(cls, access.kind, policy);
  if (!isNull) return "unknown";
  const below = Object.keys(registry).filter((p) => p.startsWith(`${path}.`));
  if (!below.length) return "unknown";
  return below.some((p) => allowed(registry[p], access.kind, policy));
}

function keeper(registry: Registry, access: ProjectionAccess) {
  return (path: string, isNull = false): boolean | "unknown" => pathVerdict(path, access, registry, isNull);
}

/** Walks a serialized result: every leaf must be registered and allowed; no internal key may appear. */
export function assertSerialized(value: unknown, access: ProjectionAccess, opts: ProjectOptions = {}): void {
  const registry = opts.registry ?? FIELD_REGISTRY;
  const policy = access.policy ?? CLASS_POLICY;
  const bad: string[] = [];
  const visit = (node: unknown, path: string) => {
    if (Array.isArray(node)) { node.forEach((el) => visit(el, `${path}[]`)); return; }
    if (node !== null && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (INTERNAL_KEY_NAMES.has(k)) bad.push(join(path, k));
        visit(v, join(path, k));
      }
      return;
    }
    if (pathVerdict(path, { kind: access.kind, policy }, registry, node === null) !== true) bad.push(path);
  };
  visit(value, "");
  if (bad.length) fail(bad, opts.log);
}

/** Projects an admin-shape response for an access kind. Throws CopProjectionError (HTTP 500) on any violation. */
export function projectCop<T = unknown>(adminResponse: unknown, access: ProjectionAccess, opts: ProjectOptions = {}): T {
  const schema = opts.schema ?? CopResponseSchema;
  const registry = opts.registry ?? FIELD_REGISTRY;
  const parsed = schema.safeParse(adminResponse);
  if (!parsed.success) fail(parsed.error.issues.map((i) => i.path.map((p) => (typeof p === "number" ? "[]" : String(p))).join(".").replace(/\.\[\]/g, "[]")), opts.log);
  const ctx: Ctx = { registry, keep: keeper(registry, access), bad: [], below: new Map() };
  const projected = walk(adminResponse, "", ctx) ?? {};
  if (ctx.bad.length) fail(ctx.bad, opts.log);
  let serialized: unknown;
  try {
    serialized = JSON.parse(JSON.stringify(projected));
  } catch {
    fail(["<serialize>"], opts.log);
  }
  assertSerialized(serialized, access, opts);
  return serialized as T;
}

/** Leaf paths of a JSON value, in the registry's path grammar. */
export function leafPaths(v: unknown, path = "", out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) {
    if (!v.length) out.add(`${path}[]#empty`);
    v.forEach((el) => leafPaths(el, `${path}[]`, out));
  } else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) leafPaths(x, path ? `${path}.${k}` : k, out);
  } else out.add(path);
  return out;
}
/** Leaf paths without the empty-array markers. */
export const leaves = (v: unknown) => new Set([...leafPaths(v)].filter((p) => !p.endsWith("#empty")));

/** Loose JSON type for poking at projected bodies in tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

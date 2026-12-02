/**
 * Skills Factory: parsing of importable formats into a library draft (docs/NSIP_ARCHITECTURE.md §7).
 *
 *   SKILL.md   — Markdown with a front-matter block (name, description, license, …); the body is the method.
 *   skill.json — NSIP format: { key, content, contract?, resources?, license? }.
 *   .zip       — a package containing SKILL.md or skill.json plus supporting files (templates/, references/,
 *                examples/, …). Executable files are dropped (skills are declarative; decision D3).
 *
 * Parsing never trusts the input: sizes are bounded, paths are normalised, and the result is screened separately.
 */
import JSZip from "jszip";
import { AppError } from "../../errors";
import { keywordsFrom } from "../discovery";
import { MAX_RESOURCE_BYTES, RESOURCE_PATH_RE, SKILL_KEY_RE, type ResourceKind, type SkillContentInput } from "../library-schema";
import { isExecutablePath, type Finding } from "./screening";

export interface ParsedResource { path: string; kind: ResourceKind; mediaType: string; text?: string; base64?: string; sizeBytes: number }
export interface ParsedSkill {
  key: string;
  content: SkillContentInput;
  contract: unknown | null;
  resources: ParsedResource[];
  license: string | null;
  /** Things parsing changed or dropped (shown to the reviewer). */
  notes: Finding[];
}

export const PACKAGE_LIMITS = { maxEntries: 300, maxUncompressedBytes: 20 * 1024 * 1024, maxMarkdownChars: 200_000 };
const INSTRUCTIONS_MAX = 18_000;

const reject = (msg: string) => new AppError(400, "invalid_skill_package", msg);

// ───────────────────────── front matter ─────────────────────────

/** A small, safe YAML subset: `key: value`, quoted strings, `[a, b]` lists and `- item` lists. Nothing is evaluated. */
export function parseFrontMatter(md: string): { data: Record<string, string | string[]>; body: string } {
  const m = md.replace(/^﻿/, "").match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { data: {}, body: md };
  const data: Record<string, string | string[]> = {};
  let listKey: string | null = null;
  const unquote = (v: string) => v.trim().replace(/^(['"])([\s\S]*)\1$/, "$2").trim();
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const item = line.match(/^\s+-\s+(.*)$/) ?? line.match(/^-\s+(.*)$/);
    if (item && listKey) { (data[listKey] as string[]).push(unquote(item[1])); continue; }
    const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase().replace(/-/g, "_");
    const value = kv[2].trim();
    if (!value) { data[key] = []; listKey = key; continue; }
    listKey = null;
    data[key] = /^\[.*\]$/.test(value) ? value.slice(1, -1).split(",").map(unquote).filter(Boolean) : unquote(value);
  }
  return { data, body: md.slice(m[0].length) };
}

const str = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(", ") : v ?? "").trim();
const list = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? v.split(",") : []).map((x) => x.trim()).filter(Boolean);

export function toKey(raw: string): string {
  const k = raw.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "s_$1").slice(0, 60);
  return SKILL_KEY_RE.test(k) ? k : `skill_${Date.now().toString(36)}`;
}

function humanize(name: string): string {
  const s = name.replace(/[-_]+/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** SKILL.md → draft. */
export function parseSkillMarkdown(md: string, fallbackName = "Imported skill"): ParsedSkill {
  if (md.length > PACKAGE_LIMITS.maxMarkdownChars) throw reject(`SKILL.md is too long (${md.length} characters; limit ${PACKAGE_LIMITS.maxMarkdownChars})`);
  const { data, body } = parseFrontMatter(md);
  const notes: Finding[] = [];
  const rawName = str(data.name) || body.match(/^#\s+(.+)$/m)?.[1]?.trim() || fallbackName;
  const name = humanize(str(data.title) || rawName).slice(0, 80);
  const description = str(data.description);
  const firstPara = body.replace(/^#.*$/gm, "").split(/\n\s*\n/).map((x) => x.trim()).find((x) => x.length > 20) ?? "";
  const summary = (description || firstPara).replace(/\s+/g, " ").slice(0, 300);
  const nameAr = str(data.name_ar) || str(data.namear);
  if (!nameAr) notes.push({ severity: "warn", code: "missing_arabic_name", message: "No Arabic name was provided; the English name is used until a reviewer adds one", location: "content.nameAr" });
  const resources: ParsedResource[] = [];
  let instructions = body.trim();
  if (instructions.length > INSTRUCTIONS_MAX) {
    const cut = instructions.lastIndexOf("\n\n", INSTRUCTIONS_MAX);
    instructions = `${instructions.slice(0, cut > 2000 ? cut : INSTRUCTIONS_MAX).trim()}\n\n(The complete method is in the resource SKILL.md.)`;
    resources.push({ path: "SKILL.md", kind: "reference", mediaType: "text/markdown", text: md, sizeBytes: Buffer.byteLength(md) });
    notes.push({ severity: "warn", code: "instructions_truncated", message: "The method was longer than the instructions limit; the full text is attached as the resource SKILL.md", location: "content.instructions" });
  }
  const tools = list(data.required_tools ?? data.nexus_tools);
  if (data.allowed_tools) notes.push({ severity: "warn", code: "foreign_tools_ignored", message: `Ignored "allowed-tools" (${str(data.allowed_tools)}): they refer to another agent runtime; Nexus tools must be listed as required-tools`, location: "frontmatter.allowed-tools" });
  return {
    key: toKey(str(data.key) || rawName),
    content: {
      name, nameAr: nameAr || name, summary, description: description.slice(0, 2000),
      keywords: (list(data.keywords).length ? list(data.keywords) : keywordsFrom(`${rawName} ${summary}`)).slice(0, 30),
      domainKey: str(data.domain) || null, instructions, requiredTools: tools,
    },
    contract: null, resources, license: str(data.license) || null, notes,
  };
}

/** skill.json (NSIP format) → draft. */
export function parseSkillJson(text: string): ParsedSkill {
  let j: Record<string, unknown>;
  try { j = JSON.parse(text); } catch { throw reject("skill.json is not valid JSON"); }
  if (!j || typeof j !== "object" || typeof j.content !== "object") throw reject('skill.json must contain a "content" object');
  const content = j.content as SkillContentInput;
  const resources = Array.isArray(j.resources) ? (j.resources as ParsedResource[]).map((r) => ({
    path: String(r.path ?? ""), kind: (r.kind ?? "reference") as ResourceKind, mediaType: String(r.mediaType ?? "text/plain"),
    text: typeof r.text === "string" ? r.text : undefined, base64: typeof r.base64 === "string" ? r.base64 : undefined,
    sizeBytes: typeof r.text === "string" ? Buffer.byteLength(r.text) : Math.floor(String(r.base64 ?? "").length * 0.75),
  })) : [];
  return { key: toKey(String(j.key ?? content.name ?? "imported_skill")), content, contract: j.contract ?? null, resources, license: typeof j.license === "string" ? j.license : null, notes: [] };
}

// ───────────────────────── packages ─────────────────────────

const TEXT_TYPES: Record<string, string> = {
  md: "text/markdown", markdown: "text/markdown", txt: "text/plain", json: "application/json", csv: "text/csv", yaml: "text/yaml", yml: "text/yaml",
  xml: "application/xml", html: "text/html", htm: "text/html", tsv: "text/tab-separated-values",
};
const BINARY_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function kindOf(path: string): ResourceKind {
  const top = path.split("/")[0].toLowerCase();
  if (/^templates?$/.test(top)) return "template";
  if (/^(references?|docs?|reference)$/.test(top)) return "reference";
  if (/^examples?$/.test(top)) return "example";
  if (/^schemas?$/.test(top)) return "schema";
  return "asset";
}

class ZipLimit extends Error {}

/**
 * Decompresses one entry as a stream and stops as soon as the ACTUAL bytes exceed `max` (S-2): sizes declared in the
 * zip headers are attacker-controlled and never trusted, so a "zip bomb" cannot inflate into memory.
 */
function readBounded(e: JSZip.JSZipObject, max: number): Promise<Buffer> {
  return new Promise((resolve, rejectP) => {
    const chunks: Buffer[] = [];
    let size = 0, done = false;
    const stream = e.nodeStream("nodebuffer");
    const stop = () => { stream.pause(); (stream as unknown as { destroy?: () => void }).destroy?.(); };
    stream.on("data", (d: Buffer) => {
      if (done) return;
      size += d.length;
      if (size > max) { done = true; stop(); rejectP(new ZipLimit()); return; }
      chunks.push(Buffer.from(d));
    });
    stream.on("error", (err: Error) => { if (!done) { done = true; rejectP(err); } });
    stream.on("end", () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
  });
}

/** Limits of a multi-skill bundle (bulk import). Each skill inside still gets the single-package limits. */
export const BUNDLE_LIMITS = { maxSkills: 60, maxEntries: 3000, maxUncompressedBytes: 40 * 1024 * 1024 };

/**
 * A bundle .zip (one top-level folder per skill, each with SKILL.md or skill.json at its root) → one .zip per skill.
 * Every entry is decompressed with the same bounded reader as single packages, against one budget for the whole
 * bundle; the per-skill packages are then imported through the normal path (parse, screening, duplicates, draft).
 */
export async function splitSkillBundle(buf: Buffer): Promise<Array<{ folder: string; zip: Buffer }>> {
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(buf); } catch { throw reject("The bundle is not a valid .zip file"); }
  const entries = Object.values(zip.files).filter((e) => !e.dir && !/(^|\/)(__MACOSX|\.git|\.DS_Store)(\/|$)/.test(e.name));
  if (entries.length > BUNDLE_LIMITS.maxEntries) throw reject(`The bundle has too many files (${entries.length}; limit ${BUNDLE_LIMITS.maxEntries})`);
  // A single bundle may wrap its skill folders in one top-level folder (as zip tools often do).
  const parts = entries.map((e) => e.name.split("/"));
  const wrapper = parts.length && parts.every((p) => p.length >= 3 && p[0] === parts[0][0]) ? `${parts[0][0]}/` : "";
  const folders = new Map<string, JSZip.JSZipObject[]>();
  for (const e of entries) {
    const rel = e.name.slice(wrapper.length);
    const slash = rel.indexOf("/");
    if (slash <= 0) continue; // loose files at the bundle root are ignored
    const folder = rel.slice(0, slash);
    folders.set(folder, [...(folders.get(folder) ?? []), e]);
  }
  const skills = [...folders.entries()].filter(([folder, es]) => es.some((e) => {
    const rest = e.name.slice(wrapper.length + folder.length + 1).toLowerCase();
    return rest === "skill.md" || rest === "skill.json";
  }));
  if (!skills.length) throw reject("The bundle must contain one folder per skill, each with SKILL.md or skill.json");
  if (skills.length > BUNDLE_LIMITS.maxSkills) throw reject(`The bundle has too many skills (${skills.length}; limit ${BUNDLE_LIMITS.maxSkills}); split it into several files`);
  let budget = BUNDLE_LIMITS.maxUncompressedBytes;
  const out: Array<{ folder: string; zip: Buffer }> = [];
  for (const [folder, es] of skills.sort(([a], [b]) => a.localeCompare(b))) {
    const pkg = new JSZip();
    for (const e of es) {
      let bytes: Buffer;
      try { bytes = await readBounded(e, Math.min(MAX_RESOURCE_BYTES * 2, budget)); }
      catch (err) {
        if (!(err instanceof ZipLimit)) throw reject("The bundle could not be decompressed");
        if (budget <= MAX_RESOURCE_BYTES * 2) throw reject("The bundle expands to an unsafe size");
        continue; // one oversized file: left out here; the skill's import reports what is missing
      }
      budget -= bytes.length;
      pkg.file(e.name.slice(wrapper.length), bytes);
    }
    out.push({ folder, zip: await pkg.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }) });
  }
  return out;
}

/** A .zip package → draft. */
export async function parseSkillPackage(buf: Buffer): Promise<ParsedSkill> {
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(buf); } catch { throw reject("The package is not a valid .zip file"); }
  const entries = Object.values(zip.files).filter((e) => !e.dir);
  if (entries.length > PACKAGE_LIMITS.maxEntries) throw reject(`The package has too many files (${entries.length}; limit ${PACKAGE_LIMITS.maxEntries})`);
  // Declared sizes are only a cheap early reject; the real limits below are enforced on actual decompressed bytes.
  let declared = 0;
  for (const e of entries) declared += (e as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
  if (declared > PACKAGE_LIMITS.maxUncompressedBytes) throw reject("The package expands to an unsafe size");
  let budget = PACKAGE_LIMITS.maxUncompressedBytes;
  const take = async (e: JSZip.JSZipObject, max: number): Promise<Buffer | null> => {
    try {
      const b = await readBounded(e, Math.min(max, budget));
      budget -= b.length;
      return b;
    } catch (err) {
      if (!(err instanceof ZipLimit)) throw reject("The package could not be decompressed");
      if (budget <= max) throw reject("The package expands to an unsafe size");
      return null; // this one file is too large; it is skipped with a note
    }
  };
  const usable = entries.filter((e) => !/(^|\/)(__MACOSX|\.git|\.DS_Store|\.[^/]+)(\/|$)/.test(e.name));
  // A file with several skill folders is a bundle: importing it here used to take the first skill silently.
  const manifestsAt = (depth: number) => new Set(usable.filter((e) => /(^|\/)(SKILL\.md|skill\.json)$/i.test(e.name) && e.name.split("/").length === depth)
    .map((e) => e.name.split("/").slice(0, -1).join("/")));
  const top = manifestsAt(2), wrapped = manifestsAt(3);
  const skillsInFile = !manifestsAt(1).size ? (top.size || wrapped.size) : 1;
  if (skillsInFile > 1) {
    throw new AppError(400, "skill_bundle_detected", `This file contains ${skillsInFile} skills. Turn on "This file is a bundle of several skills" to import them all.`);
  }
  const manifest = usable.find((e) => /(^|\/)SKILL\.md$/i.test(e.name) && e.name.split("/").length <= 2) ?? usable.find((e) => /(^|\/)skill\.json$/i.test(e.name) && e.name.split("/").length <= 2);
  if (!manifest) throw reject("The package must contain SKILL.md or skill.json at its root (or in one top-level folder)");
  const root = manifest.name.includes("/") ? manifest.name.slice(0, manifest.name.lastIndexOf("/") + 1) : "";
  const manifestBytes = await take(manifest, 1024 * 1024);
  if (!manifestBytes) throw reject("The manifest is larger than 1 MB");
  const text = manifestBytes.toString("utf8");
  const parsed = /\.json$/i.test(manifest.name) ? parseSkillJson(text) : parseSkillMarkdown(text, root.replace(/\/$/, "") || "Imported skill");
  let total = 0;
  for (const e of usable) {
    if (e === manifest || !e.name.startsWith(root)) continue;
    const path = e.name.slice(root.length);
    if (/^LICEN[SC]E(\.(md|txt))?$/i.test(path) && !parsed.license) { parsed.license = (await take(e, 256 * 1024))?.toString("utf8").split("\n")[0].trim().slice(0, 200) || null; }
    if (isExecutablePath(path)) {
      parsed.notes.push({ severity: "warn", code: "executable_dropped", message: "Executable file not imported (skills are declarative; decision D3)", location: `resources.${path}` });
      continue;
    }
    if (!RESOURCE_PATH_RE.test(path)) { parsed.notes.push({ severity: "warn", code: "path_dropped", message: "File skipped: unsupported path", location: `resources.${path}` }); continue; }
    const ext = path.split(".").pop()!.toLowerCase();
    const bytes = await take(e, MAX_RESOURCE_BYTES);
    if (!bytes) { parsed.notes.push({ severity: "warn", code: "resource_too_large", message: "File skipped: larger than 4 MB", location: `resources.${path}` }); continue; }
    total += bytes.length;
    if (TEXT_TYPES[ext]) parsed.resources.push({ path, kind: kindOf(path), mediaType: TEXT_TYPES[ext], text: bytes.toString("utf8"), sizeBytes: bytes.length });
    else if (BINARY_TYPES[ext]) parsed.resources.push({ path, kind: kindOf(path), mediaType: BINARY_TYPES[ext], base64: bytes.toString("base64"), sizeBytes: bytes.length });
    else parsed.notes.push({ severity: "warn", code: "type_dropped", message: `File skipped: unsupported type ".${ext}"`, location: `resources.${path}` });
  }
  if (total > PACKAGE_LIMITS.maxUncompressedBytes) throw reject("The package's files are too large in total");
  return parsed;
}

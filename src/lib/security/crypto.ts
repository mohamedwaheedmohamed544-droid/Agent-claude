import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export function sha256(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Deterministic JSON (sorted keys) so equal params always hash identically. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

/**
 * Encryption keys (AES-256-GCM) with rotation.
 *
 *   NEXUS_ENCRYPTION_KEY            current key: encrypts everything new
 *   NEXUS_ENCRYPTION_KEYS_PREVIOUS  optional, comma-separated: older keys, used only to decrypt until re-encryption
 *                                   (cron tick / admin) has moved every value to the current key
 *
 * Each key has an id derived from a one-way fingerprint (never the key), carried in the ciphertext:
 *   v2.<keyId>.<iv>.<tag>.<ciphertext>   (base64url parts)
 * Legacy v1.<iv>.<tag>.<ciphertext> values (no key id) are still readable: GCM authentication rejects a wrong key,
 * so each configured key is tried in turn.
 */
interface Key { id: string; bytes: Buffer }

function toKey(raw: string): Key {
  const decoded = Buffer.from(raw, "base64");
  const bytes = decoded.length === 32 ? decoded : createHash("sha256").update(raw).digest();
  return { id: createHash("sha256").update(Buffer.concat([Buffer.from("nexus-key-id:"), bytes])).digest("hex").slice(0, 12), bytes };
}

export function currentKey(): Key {
  const raw = process.env.NEXUS_ENCRYPTION_KEY;
  if (!raw) throw new Error("NEXUS_ENCRYPTION_KEY is not configured (required to store integration tokens)");
  return toKey(raw);
}

export function previousKeys(): Key[] {
  return (process.env.NEXUS_ENCRYPTION_KEYS_PREVIOUS ?? "").split(",").map((k) => k.trim()).filter(Boolean).map(toKey);
}

function allKeys(): Key[] {
  const cur = currentKey();
  return [cur, ...previousKeys().filter((k) => k.id !== cur.id)];
}

export function hasEncryptionKey(): boolean {
  return Boolean(process.env.NEXUS_ENCRYPTION_KEY);
}

/**
 * True when NEXUS_ENCRYPTION_KEY is 32 random bytes (base64), as recommended. Any other value still works (it is
 * hashed into a key) but is only as strong as the passphrase, so status pages warn about it.
 */
export function currentKeyIsRaw256(): boolean {
  const raw = process.env.NEXUS_ENCRYPTION_KEY ?? "";
  return Buffer.from(raw, "base64").length === 32;
}

/** Key id of the current key (safe to show: a truncated one-way fingerprint). */
export function currentKeyId(): string {
  return currentKey().id;
}

/** AES-256-GCM with the current key. Output: v2.<keyId>.<iv>.<tag>.<ciphertext> (base64url). */
export function encryptSecret(plaintext: string): string {
  const key = currentKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.bytes, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v2", key.id, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

function open(key: Buffer, iv: string, tag: string, ct: string): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
}

/** Which key a ciphertext uses: a key id, "legacy" (v1, unknown key) or null when the format is not recognised. */
export function ciphertextKeyId(payload: string): string | null {
  const parts = payload.split(".");
  if (parts[0] === "v2" && parts.length === 5) return parts[1];
  if (parts[0] === "v1" && parts.length === 4) return "legacy";
  return null;
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(".");
  if (parts[0] === "v2" && parts.length === 5) {
    const key = allKeys().find((k) => k.id === parts[1]);
    if (!key) throw new Error("Ciphertext was encrypted with a key that is not configured (add it to NEXUS_ENCRYPTION_KEYS_PREVIOUS)");
    return open(key.bytes, parts[2], parts[3], parts[4]);
  }
  if (parts[0] === "v1" && parts.length === 4) {
    for (const k of allKeys()) {
      try { return open(k.bytes, parts[1], parts[2], parts[3]); } catch { /* wrong key: GCM authentication failed, try the next */ }
    }
    throw new Error("Legacy ciphertext could not be decrypted with any configured key");
  }
  throw new Error("Unsupported ciphertext version");
}

/** True when the value is already encrypted with the current key (nothing to re-encrypt). */
export function isCurrent(payload: string): boolean {
  return ciphertextKeyId(payload) === currentKey().id;
}

/**
 * Credential shapes removed from text before it is persisted (memory, logs, errors, tool outputs). Regex redaction is a
 * last line of defence, not the primary control: secrets are never placed in prompts, responses or logs by design.
 */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{16,}/gi, // Authorization header values
  /\b(?:api[_-]?key|apikey|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd)\b\s*["']?\s*[:=]\s*["']?[^\s"',;]{8,}/gi,
  /AIza[0-9A-Za-z_-]{30,}/g, // Google API keys
  /\bpat-(?:na|eu|ap)\d-[0-9a-f-]{20,}/gi, // HubSpot private app tokens
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  // OpenAI/Anthropic-style keys. Not inside a word: "task-router-…" and "risk-management-…" are not keys.
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g,
  /(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /postgres(?:ql)?:\/\/[^\s"']+/g,
  /\b(?:mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s"']+/g,
];

/** Strip anything that looks like a credential. Used before persisting memory, logs and errors. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out;
}

export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

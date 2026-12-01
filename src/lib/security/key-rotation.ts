/**
 * Encryption key rotation (Product Master V1.1 §10 "Secret Rotation").
 *
 * ENCRYPTED_COLUMNS lists every column that stores encryptSecret() output; a test fails if a ciphertext appears in a
 * column that is not listed. Re-encryption moves values to the current key in small batches, each row under a row
 * lock (FOR UPDATE SKIP LOCKED, so a concurrent OAuth token refresh is never overwritten). Values no configured key
 * can decrypt are counted and left untouched — never destroyed.
 */
import { query, transaction } from "../db";
import { audit } from "../audit";
import { ciphertextKeyId, currentKeyId, currentKeyIsRaw256, decryptSecret, encryptSecret, hasEncryptionKey, previousKeys } from "./crypto";

/** workspaceColumn null = platform-level rows (not counted or re-encrypted when a single workspace is requested). */
export const ENCRYPTED_COLUMNS: Array<{ table: string; column: string; pk: string; workspaceColumn: string | null }> = [
  { table: "integrations", column: "encrypted_tokens", pk: "id", workspaceColumn: "workspace_id" },
  { table: "user_mfa", column: "secret_enc", pk: "user_id", workspaceColumn: null },
  { table: "admin_panel_mfa", column: "secret_enc", pk: "id", workspaceColumn: null },
];

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const scope = (c: { workspaceColumn: string | null }, n: number) =>
  c.workspaceColumn ? `($${n}::uuid IS NULL OR ${ident(c.workspaceColumn)} = $${n})` : `$${n}::uuid IS NULL`;

export interface KeyStatus {
  configured: boolean;
  currentKeyId: string | null;
  previousKeyIds: string[];
  /** Ciphertexts per key id ("legacy" = v1 format without a key id). */
  byKey: Record<string, number>;
  pending: number;
  /** Encrypted with a key id that is neither current nor previous: unreadable until that key is configured again. */
  unknownKey: number;
  /** False when the key is a passphrase rather than 32 random bytes (still works, but weaker). */
  keyIsRandom256?: boolean;
}

/** `workspaceId` limits the counts to one workspace (default: the whole platform). */
export async function keyStatus(opts: { workspaceId?: string } = {}): Promise<KeyStatus> {
  if (!hasEncryptionKey()) return { configured: false, currentKeyId: null, previousKeyIds: [], byKey: {}, pending: 0, unknownKey: 0 };
  const cur = currentKeyId();
  const prev = previousKeys().map((k) => k.id).filter((id) => id !== cur);
  const byKey: Record<string, number> = {};
  for (const c of ENCRYPTED_COLUMNS) {
    const rows = await query<{ kid: string | null; n: number }>(
      `SELECT CASE WHEN split_part(${ident(c.column)}, '.', 1) = 'v2' THEN split_part(${ident(c.column)}, '.', 2)
                   WHEN split_part(${ident(c.column)}, '.', 1) = 'v1' THEN 'legacy' ELSE 'unrecognised' END AS kid, count(*)::int AS n
         FROM ${ident(c.table)} WHERE ${ident(c.column)} IS NOT NULL AND ${scope(c, 1)} GROUP BY 1`, [opts.workspaceId ?? null]);
    for (const r of rows) byKey[r.kid ?? "unrecognised"] = (byKey[r.kid ?? "unrecognised"] ?? 0) + r.n;
  }
  const pending = Object.entries(byKey).filter(([k]) => k !== cur).reduce((s, [, n]) => s + n, 0);
  const unknownKey = Object.entries(byKey).filter(([k]) => k !== cur && k !== "legacy" && !prev.includes(k)).reduce((s, [, n]) => s + n, 0);
  return { configured: true, currentKeyId: cur, previousKeyIds: prev, byKey, pending, unknownKey, keyIsRandom256: currentKeyIsRaw256() };
}

/**
 * Re-encrypts up to `limit` values that are not under the current key. Returns counts; safe to run repeatedly and
 * concurrently with normal use.
 */
export async function reencryptBatch(limit = 200, actor: { userId?: string | null } = {}, opts: { workspaceId?: string } = {}): Promise<{ reencrypted: number; failed: number; remaining: number }> {
  if (!hasEncryptionKey()) return { reencrypted: 0, failed: 0, remaining: 0 };
  const cur = currentKeyId();
  let reencrypted = 0;
  let failed = 0;
  // Only values a configured key can open: legacy v1 or a previous key id. Values under an unknown key are left alone.
  const prev = previousKeys().map((k) => k.id).filter((id) => id !== cur);
  for (const c of ENCRYPTED_COLUMNS) {
    let after = "";
    while (reencrypted + failed < limit) {
      const batch = await transaction(async (tx) => {
        const rows = await query<{ pk: string; value: string }>(
          `SELECT ${ident(c.pk)}::text AS pk, ${ident(c.column)} AS value FROM ${ident(c.table)}
            WHERE ${ident(c.column)} IS NOT NULL AND ${ident(c.pk)}::text > $1 AND ${scope(c, 4)}
              AND (split_part(${ident(c.column)}, '.', 1) = 'v1' OR (split_part(${ident(c.column)}, '.', 1) = 'v2' AND split_part(${ident(c.column)}, '.', 2) = ANY($2::text[])))
            ORDER BY ${ident(c.pk)}::text LIMIT $3 FOR UPDATE SKIP LOCKED`, [after, prev, Math.min(50, limit - reencrypted - failed), opts.workspaceId ?? null], tx);
        for (const r of rows) {
          after = r.pk; // cursor moves past failures too, so an unreadable value never blocks the rest
          let plain: string;
          try { plain = decryptSecret(r.value); } catch { failed++; continue; }
          await query(`UPDATE ${ident(c.table)} SET ${ident(c.column)}=$2 WHERE ${ident(c.pk)}::text=$1`, [r.pk, encryptSecret(plain)], tx);
          reencrypted++;
        }
        return rows.length;
      });
      if (!batch) break;
    }
  }
  const status = await keyStatus(opts);
  if (reencrypted || failed) {
    await audit({ userId: actor.userId ?? null, actorType: actor.userId ? "user" : "system", action: "encryption.reencrypted",
      metadata: { reencrypted, failed, remaining: status.pending, currentKeyId: cur } });
  }
  return { reencrypted, failed, remaining: status.pending };
}

/** Exposed for the coverage test: does a value look like encryptSecret() output? */
export const looksEncrypted = (v: unknown) => typeof v === "string" && ciphertextKeyId(v) !== null;

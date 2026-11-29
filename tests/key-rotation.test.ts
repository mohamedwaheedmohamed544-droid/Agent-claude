/**
 * Encryption key rotation (Product Master V1.1 §10): versioned ciphertexts, legacy v1 compatibility, decryption with
 * previous keys, batched re-encryption that never destroys unreadable values, and coverage of every stored
 * ciphertext by the re-encryption registry. Scoped to this test's workspaces (the test database is shared).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { query, queryOne } from "@/lib/db";
import { ciphertextKeyId, currentKeyId, decryptSecret, encryptSecret, isCurrent } from "@/lib/security/crypto";
import { ENCRYPTED_COLUMNS, keyStatus, looksEncrypted, reencryptBatch } from "@/lib/security/key-rotation";
import { apiKeyToken } from "@/lib/integrations/apikey";
import { makeUser } from "./helpers";

const KEY_A = randomBytes(32).toString("base64");
const KEY_B = randomBytes(32).toString("base64");
const KEY_C = randomBytes(32).toString("base64");
const saved = { cur: process.env.NEXUS_ENCRYPTION_KEY, prev: process.env.NEXUS_ENCRYPTION_KEYS_PREVIOUS };
const useKeys = (cur: string, prev?: string) => {
  process.env.NEXUS_ENCRYPTION_KEY = cur;
  if (prev === undefined) delete process.env.NEXUS_ENCRYPTION_KEYS_PREVIOUS; else process.env.NEXUS_ENCRYPTION_KEYS_PREVIOUS = prev;
};
afterEach(() => {
  process.env.NEXUS_ENCRYPTION_KEY = saved.cur;
  if (saved.prev === undefined) delete process.env.NEXUS_ENCRYPTION_KEYS_PREVIOUS; else process.env.NEXUS_ENCRYPTION_KEYS_PREVIOUS = saved.prev;
});

/** The pre-rotation format: v1.<iv>.<tag>.<ct> with no key id. */
function legacyV1(plain: string, rawKey: string): string {
  const b = Buffer.from(rawKey, "base64");
  const key = b.length === 32 ? b : createHash("sha256").update(rawKey).digest();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

describe("Versioned encryption", () => {
  it("writes v2 ciphertexts tagged with a key id that is a fingerprint, not the key", () => {
    useKeys(KEY_A);
    const ct = encryptSecret("hello");
    expect(ct.split(".")).toHaveLength(5);
    expect(ciphertextKeyId(ct)).toBe(currentKeyId());
    expect(currentKeyId()).toMatch(/^[0-9a-f]{12}$/);
    expect(ct).not.toContain(KEY_A);
    expect(decryptSecret(ct)).toBe("hello");
    expect(isCurrent(ct)).toBe(true);
  });

  it("still reads legacy v1 values, and values under a previous key after rotation", () => {
    useKeys(KEY_A);
    const old = encryptSecret("token-a");
    const legacy = legacyV1("token-legacy", KEY_A);
    expect(decryptSecret(legacy)).toBe("token-legacy");
    useKeys(KEY_B, KEY_A);
    expect(decryptSecret(old)).toBe("token-a");
    expect(decryptSecret(legacy)).toBe("token-legacy");
    expect(isCurrent(old)).toBe(false);
    useKeys(KEY_B);
    expect(() => decryptSecret(old)).toThrow(/not configured/);
    expect(() => decryptSecret(legacy)).toThrow(/could not be decrypted/);
  });

  it("rejects tampered ciphertexts", () => {
    useKeys(KEY_A);
    const parts = encryptSecret("secret").split(".");
    parts[4] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptSecret(parts.join("."))).toThrow();
  });
});

describe("Re-encryption", () => {
  it("moves every readable value to the current key in batches, leaves unreadable ones untouched, and keeps integrations working", async () => {
    const u = await makeUser("Rotation");
    useKeys(KEY_A);
    const bundle = JSON.stringify({ access_token: "hubspot-token-123" });
    await query("INSERT INTO integrations(workspace_id, provider, status, encrypted_tokens, kind) VALUES ($1,'hubspot','connected',$2,'api_key')", [u.workspaceId, encryptSecret(bundle)]);
    await query("INSERT INTO integrations(workspace_id, provider, status, encrypted_tokens) VALUES ($1,'google','connected',$2)", [u.workspaceId, legacyV1(bundle, KEY_A)]);
    useKeys(KEY_C);
    await query("INSERT INTO integrations(workspace_id, provider, status, encrypted_tokens) VALUES ($1,'microsoft','connected',$2)", [u.workspaceId, encryptSecret(bundle)]);

    useKeys(KEY_B, KEY_A); // rotate: B is current, A is previous, C is unknown (lost)
    const before = await keyStatus({ workspaceId: u.workspaceId });
    expect(before).toMatchObject({ pending: 3, unknownKey: 1 });
    expect(before.byKey.legacy).toBe(1);

    const r = await reencryptBatch(1, {}, { workspaceId: u.workspaceId }); // small batch
    expect(r.reencrypted).toBe(1);
    const r2 = await reencryptBatch(100, {}, { workspaceId: u.workspaceId });
    expect(r2).toMatchObject({ reencrypted: 1, failed: 0, remaining: 1 });
    const r3 = await reencryptBatch(100, {}, { workspaceId: u.workspaceId }); // idempotent; the unknown-key value is skipped, not retried forever
    expect(r3).toMatchObject({ reencrypted: 0, remaining: 1 });

    const rows = await query<{ provider: string; encrypted_tokens: string }>("SELECT provider, encrypted_tokens FROM integrations WHERE workspace_id=$1 ORDER BY provider", [u.workspaceId]);
    const by = Object.fromEntries(rows.map((x) => [x.provider, x.encrypted_tokens]));
    expect(isCurrent(by.hubspot)).toBe(true);
    expect(isCurrent(by.google)).toBe(true);
    expect(isCurrent(by.microsoft)).toBe(false); // untouched, not destroyed
    expect(decryptSecret(by.google)).toBe(bundle);

    useKeys(KEY_B); // the previous key can now be removed
    expect(await apiKeyToken(u.workspaceId, "hubspot")).toBe("hubspot-token-123");
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE action='encryption.reencrypted' ORDER BY created_at DESC LIMIT 1")).not.toBeNull();
  });

  it("covers every column that stores ciphertexts", async () => {
    const u = await makeUser("Coverage");
    await query("INSERT INTO integrations(workspace_id, provider, status, encrypted_tokens) VALUES ($1,'hubspot','connected',$2)", [u.workspaceId, encryptSecret("x")]);
    const cols = await query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public' AND data_type IN ('text','character varying')`);
    const found: string[] = [];
    for (const c of cols) {
      const hit = await queryOne<{ v: string }>(`SELECT "${c.column_name}" AS v FROM "${c.table_name}" WHERE "${c.column_name}" ~ '^v[12]\\.[A-Za-z0-9_-]+\\.' LIMIT 1`).catch(() => null);
      if (hit && looksEncrypted(hit.v)) found.push(`${c.table_name}.${c.column_name}`);
    }
    const registered = ENCRYPTED_COLUMNS.map((c) => `${c.table}.${c.column}`);
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((f) => !registered.includes(f))).toEqual([]);
  });
});

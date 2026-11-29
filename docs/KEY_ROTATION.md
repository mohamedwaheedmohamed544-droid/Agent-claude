# Encryption Key Rotation

Product Master V1.1 §10 "Secret Rotation". Integration credentials (OAuth tokens, API-key connector tokens) are
encrypted with AES-256-GCM. Since this change every ciphertext records which key encrypted it, so the key can be
replaced without downtime and without losing stored connections.

## Format

* New values: `v2.<keyId>.<iv>.<tag>.<ciphertext>`. `keyId` is the first 12 hex characters of a SHA-256 fingerprint
  of the key, never the key itself.
* Older values: `v1.<iv>.<tag>.<ciphertext>` (no key id). They remain readable: each configured key is tried, and
  GCM authentication rejects a wrong key. Re-encryption upgrades them to v2.

## Environment variables

| Variable | Meaning |
|---|---|
| `NEXUS_ENCRYPTION_KEY` | Current key. Encrypts everything new. 32 random bytes, base64 (`openssl rand -base64 32`). |
| `NEXUS_ENCRYPTION_KEYS_PREVIOUS` | Optional, comma-separated older keys. Used only to read values until they are re-encrypted. |

## Rotating the key

1. Generate a new key: `openssl rand -base64 32`.
2. In Vercel (Production and Preview), set `NEXUS_ENCRYPTION_KEYS_PREVIOUS` to the **current** key, then set
   `NEXUS_ENCRYPTION_KEY` to the **new** key. Redeploy. Nothing breaks: old values are read with the previous key, new
   values use the new key.
3. Re-encryption runs automatically on every cron tick (200 values per tick). A platform administrator can also run
   it on demand: `POST /api/admin/encryption`.
4. Check progress with `GET /api/admin/encryption` (platform administrators): `pending` must reach **0**.
5. Remove `NEXUS_ENCRYPTION_KEYS_PREVIOUS` and redeploy. The old key is no longer needed anywhere.

Never remove a previous key while `pending` is above 0: values still under it would become unreadable and the
affected integrations would need to be reconnected.

## Safety properties

* Each row is re-encrypted under a row lock (`FOR UPDATE SKIP LOCKED`), so a concurrent OAuth token refresh is never
  overwritten.
* A value that no configured key can decrypt is counted (`unknownKey`) and left untouched; it is never deleted.
* Every batch is audited (`encryption.reencrypted`, with counts only).
* Status responses contain key ids and counts, never key material. Counts span all workspaces, so they are shown
  only to platform administrators (System health shows the block to them only).
* `ENCRYPTED_COLUMNS` (`src/lib/security/key-rotation.ts`) lists every column holding ciphertexts; a test fails if a
  ciphertext is found in a column that is not listed.

## Tests

`tests/key-rotation.test.ts`: v2 format and fingerprint ids, legacy v1 reads, reads with a previous key, tamper
detection, batched re-encryption with an unreadable value left untouched, integrations working after the previous
key is removed, and registry coverage.

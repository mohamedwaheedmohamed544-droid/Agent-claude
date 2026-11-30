/**
 * Platform audit log: every platform-level action (role changes, key re-encryption, platform users' security events).
 *
 * - Append-only in the database (triggers reject UPDATE, DELETE, TRUNCATE).
 * - Tamper-evident: each entry's hash covers its content and the previous entry's hash. verifyPlatformAudit recomputes
 *   the chain and reports the first entry that does not match, so edits that bypass the triggers are detected.
 * - Written inside the caller's transaction where there is one, so an action and its audit entry commit together.
 *   Entries are serialized under an advisory lock to keep the chain linear.
 */
import { query, queryOne, transaction, type Queryable } from "../db";
import { canonicalJson, redactSecrets, sha256 } from "../security/crypto";

export const GENESIS_HASH = "0".repeat(64);

export interface PlatformAuditInput {
  actorUserId?: string | null;
  /** Email of the actor at the time, or 'cli' / 'bootstrap' / 'system'. Looked up from actorUserId when omitted. */
  actorLabel?: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  customerRef?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

interface Row {
  id: string; occurred_at: Date; actor_user_id: string | null; actor_label: string; action: string; target_type: string | null;
  target_id: string | null; customer_ref: string | null; reason: string | null; metadata: Record<string, unknown>; ip: string | null;
  prev_hash: string; hash: string;
}

function entryHash(prev: string, e: Omit<Row, "id" | "prev_hash" | "hash">): string {
  return sha256(prev + canonicalJson({
    occurredAt: e.occurred_at.toISOString(), actorUserId: e.actor_user_id, actorLabel: e.actor_label, action: e.action,
    targetType: e.target_type, targetId: e.target_id, customerRef: e.customer_ref, reason: e.reason, metadata: e.metadata, ip: e.ip,
  }));
}

/** Appends one entry. Pass the caller's transaction client so the entry commits (or rolls back) with the action. */
export async function platformAudit(e: PlatformAuditInput, client?: Queryable): Promise<void> {
  const run = async (c: Queryable) => {
    await queryOne("SELECT pg_advisory_xact_lock(hashtext('nexus:platform-audit'))", [], c);
    let label = e.actorLabel;
    if (!label && e.actorUserId) label = (await queryOne<{ email: string }>("SELECT email FROM users WHERE id=$1", [e.actorUserId], c))?.email;
    const prev = (await queryOne<{ hash: string }>("SELECT hash FROM platform_audit_log ORDER BY id DESC LIMIT 1", [], c))?.hash ?? GENESIS_HASH;
    const entry = {
      occurred_at: new Date(), actor_user_id: e.actorUserId ?? null, actor_label: (label ?? "system").slice(0, 254), action: e.action,
      target_type: e.targetType ?? null, target_id: e.targetId ?? null, customer_ref: e.customerRef ?? null,
      reason: e.reason ? e.reason.slice(0, 1000) : null,
      metadata: e.metadata ? JSON.parse(redactSecrets(JSON.stringify(e.metadata))) as Record<string, unknown> : {},
      ip: e.ip ?? null,
    };
    await query(
      `INSERT INTO platform_audit_log(occurred_at, actor_user_id, actor_label, action, target_type, target_id, customer_ref, reason, metadata, ip, prev_hash, hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [entry.occurred_at, entry.actor_user_id, entry.actor_label, entry.action, entry.target_type, entry.target_id, entry.customer_ref,
        entry.reason, entry.metadata, entry.ip, prev, entryHash(prev, entry)], c);
  };
  return client ? run(client) : transaction(run);
}

export interface PlatformAuditEntry {
  id: string; occurredAt: Date; actorUserId: string | null; actorLabel: string; action: string; targetType: string | null;
  targetId: string | null; customerRef: string | null; reason: string | null; metadata: Record<string, unknown>; ip: string | null;
}

/** Newest first. `before` is an entry id for paging. */
export async function listPlatformAudit(opts: { limit?: number; before?: string | null; action?: string | null; actorUserId?: string | null } = {}): Promise<PlatformAuditEntry[]> {
  const rows = await query<Row>(
    `SELECT * FROM platform_audit_log
      WHERE ($1::bigint IS NULL OR id < $1) AND ($2::text IS NULL OR action = $2) AND ($3::uuid IS NULL OR actor_user_id = $3)
      ORDER BY id DESC LIMIT $4`,
    [opts.before ?? null, opts.action ?? null, opts.actorUserId ?? null, Math.min(Math.max(opts.limit ?? 50, 1), 200)]);
  return rows.map((r) => ({
    id: String(r.id), occurredAt: r.occurred_at, actorUserId: r.actor_user_id, actorLabel: r.actor_label, action: r.action,
    targetType: r.target_type, targetId: r.target_id, customerRef: r.customer_ref, reason: r.reason, metadata: r.metadata, ip: r.ip,
  }));
}

/**
 * Recomputes the hash chain from the first entry. ok=false names the first entry whose content or link does not match
 * (edited, deleted or inserted out of band).
 */
export async function verifyPlatformAudit(client?: Queryable): Promise<{ ok: boolean; checked: number; firstBadId: string | null; problem: string | null }> {
  let prev = GENESIS_HASH;
  let checked = 0;
  let after = "0";
  for (;;) {
    const rows = await query<Row>("SELECT * FROM platform_audit_log WHERE id > $1 ORDER BY id LIMIT 1000", [after], client);
    if (!rows.length) return { ok: true, checked, firstBadId: null, problem: null };
    for (const r of rows) {
      if (r.prev_hash !== prev) return { ok: false, checked, firstBadId: String(r.id), problem: "chain broken (an entry before it was changed or removed)" };
      if (entryHash(prev, r) !== r.hash) return { ok: false, checked, firstBadId: String(r.id), problem: "content does not match its hash" };
      prev = r.hash; checked++; after = String(r.id);
    }
  }
}

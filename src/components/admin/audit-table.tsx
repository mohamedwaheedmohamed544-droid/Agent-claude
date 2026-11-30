"use client";

import { useApp } from "@/components/providers";
import { Alert, Badge, Table, Td, Th } from "@/components/ui";

export interface AuditEntry {
  id: string; occurredAt: string; actorUserId: string | null; actorLabel: string; action: string; targetType: string | null;
  targetId: string | null; customerRef: string | null; reason: string | null; metadata: Record<string, unknown>; ip: string | null;
}
export interface Integrity { ok: boolean; checked: number; firstBadId: string | null; problem: string | null }

export function useDate() {
  const { locale } = useApp();
  return (iso: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar" : "en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

export function actionLabel(t: (k: string) => string, action: string) {
  const k = `adm.action.${action}`;
  const v = t(k);
  return v === k ? action : v;
}

/** Short, non-sensitive summary of an entry's metadata (role changes, refusals, counts). */
function details(e: AuditEntry): string {
  const m = e.metadata ?? {};
  if ("from" in m || "to" in m) return `${m.from ?? "—"} → ${m.to ?? "—"}`;
  if (e.action === "platform.access.denied") return `${m.permission ?? ""} (${m.reason ?? ""})`;
  if (e.action === "platform.encryption.reencrypted") return `${m.reencrypted ?? 0} / ${m.remaining ?? 0}`;
  return "";
}

export function IntegrityBanner({ integrity }: { integrity: Integrity }) {
  const { t } = useApp();
  return integrity.ok
    ? <Alert tone="success">{t("adm.integrity.ok", { n: integrity.checked })}</Alert>
    : <Alert tone="danger">{t("adm.integrity.bad", { id: integrity.firstBadId ?? "?", problem: integrity.problem ?? "" })}</Alert>;
}

export function AuditTable({ entries }: { entries: AuditEntry[] }) {
  const { t } = useApp();
  const fmt = useDate();
  if (!entries.length) return <p className="px-4 py-6 text-sm text-fg-3">{t("adm.audit.empty")}</p>;
  return (
    <Table>
      <thead><tr>
        <Th>{t("adm.audit.when")}</Th><Th>{t("adm.audit.action")}</Th><Th>{t("adm.audit.actor")}</Th>
        <Th>{t("adm.audit.target")}</Th><Th>{t("adm.audit.details")}</Th><Th>{t("adm.audit.reason")}</Th>
      </tr></thead>
      <tbody>
        {entries.map((e) => (
          <tr key={e.id} data-testid="audit-row">
            <Td className="whitespace-nowrap text-[12.5px]">{fmt(e.occurredAt)}</Td>
            <Td><Badge tone={e.action === "platform.access.denied" || e.action === "platform.account.locked" ? "danger" : "neutral"}>{actionLabel(t, e.action)}</Badge></Td>
            <Td className="max-w-[220px] truncate text-[12.5px]"><bdi>{e.actorLabel}</bdi></Td>
            <Td className="max-w-[160px] truncate font-mono text-[11.5px]"><bdi>{e.targetId ? `${e.targetType ?? ""}:${e.targetId.slice(0, 8)}` : "—"}</bdi></Td>
            <Td className="text-[12.5px]"><bdi>{details(e) || "—"}</bdi></Td>
            <Td className="max-w-[260px] truncate text-[12.5px]">{e.reason ?? "—"}</Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

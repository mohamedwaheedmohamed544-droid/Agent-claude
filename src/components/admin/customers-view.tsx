"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { useApp } from "@/components/providers";
import { Badge, Button, Card, ErrorState, Input, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { useDate } from "./audit-table";
import { ACCOUNT_TONE } from "./account-status-card";

export interface Usage { costUsd: number; tokens: number; requests: number }
interface Customer {
  kind: "organization" | "workspace"; id: string; name: string; createdAt: string; owner: { name: string; email: string } | null;
  workspaces: number; members: number; tasks: number; activeAgents: number; lastActivityAt: string | null; deletionScheduled: number;
  account: { status: string };
  usage30d?: Usage;
}

export function useMoney() {
  const { locale } = useApp();
  return (n: number) => new Intl.NumberFormat(locale === "ar" ? "ar" : "en", { style: "currency", currency: "USD", maximumFractionDigits: n < 10 ? 2 : 0 }).format(n);
}

export function CustomersView() {
  const { t } = useApp();
  const fmt = useDate();
  const money = useMoney();
  const [input, setInput] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => { const id = setTimeout(() => { setQ(input.trim()); setPage(1); }, 300); return () => clearTimeout(id); }, [input]);
  const qs = new URLSearchParams({ page: String(page), ...(q ? { q } : {}) });
  const { data, error, reload } = useApi<{ customers: Customer[]; total: number; page: number; pageSize: number }>(`/api/admin/customers?${qs}`);
  const showUsage = data?.customers.some((c) => c.usage30d) ?? false;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="space-y-6">
      <PageHeader title={t("adm.nav.customers")} description={t("adm.cust.desc")} />
      <div className="relative max-w-md">
        <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-fg-3" aria-hidden />
        <Input className="ps-9" aria-label={t("adm.cust.search")} placeholder={t("adm.cust.search")} value={input} onChange={(e) => setInput(e.target.value)} />
      </div>
      <Card>
        {!data ? <div className="p-5"><Skeleton className="h-32" /></div> : !data.customers.length ? <p className="px-5 py-8 text-sm text-fg-3">{t("adm.cust.empty")}</p> : (
          <Table>
            <thead><tr>
              <Th>{t("adm.cust.name")}</Th><Th>{t("adm.cust.owner")}</Th><Th>{t("adm.cust.workspaces")}</Th><Th>{t("adm.cust.members")}</Th>
              <Th>{t("adm.cust.tasks")}</Th>{showUsage && <Th>{t("adm.cust.cost30")}</Th>}<Th>{t("adm.cust.lastActivity")}</Th>
            </tr></thead>
            <tbody>
              {data.customers.map((c) => (
                <tr key={`${c.kind}:${c.id}`} data-testid="customer-row">
                  <Td>
                    <Link href={`/admin/customers/${c.kind}/${c.id}`} className="font-medium text-fg hover:text-accent hover:underline"><bdi>{c.name}</bdi></Link>
                    <span className="mt-0.5 flex flex-wrap gap-1.5">
                      <Badge tone={c.kind === "organization" ? "accent" : "neutral"}>{t(`adm.cust.kind.${c.kind}`)}</Badge>
                      {c.account.status !== "active" && <Badge tone={ACCOUNT_TONE[c.account.status] ?? "neutral"}>{t(`adm.acct.status.${c.account.status}`)}</Badge>}
                      {c.deletionScheduled > 0 && <Badge tone="danger">{t("adm.cust.deletion")}</Badge>}
                    </span>
                  </Td>
                  <Td className="text-[12.5px]">{c.owner ? <><span className="block text-fg">{c.owner.name}</span><bdi className="text-fg-3">{c.owner.email}</bdi></> : "—"}</Td>
                  <Td className="tabular-nums">{c.workspaces}</Td>
                  <Td className="tabular-nums">{c.members}</Td>
                  <Td className="tabular-nums">{c.tasks}</Td>
                  {showUsage && <Td className="tabular-nums">{c.usage30d ? money(c.usage30d.costUsd) : "—"}</Td>}
                  <Td className="whitespace-nowrap text-[12.5px]">{c.lastActivityAt ? fmt(c.lastActivityAt) : t("adm.cust.never")}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {data && (
        <div className="flex items-center justify-between text-sm text-fg-3">
          <span>{t("adm.cust.total", { n: data.total })}</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t("adm.cust.prev")}</Button>
            <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>{t("adm.cust.next")}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

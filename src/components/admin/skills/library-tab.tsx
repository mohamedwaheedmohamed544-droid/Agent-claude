"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { Plus, Rocket, Search } from "lucide-react";
import { useT } from "@/components/providers";
import { Badge, Button, Card, Dialog, EmptyState, ErrorState, Input, Select, Skeleton, Table, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { useDate } from "../audit-table";
import { ReleaseDialog } from "./release-dialog";
import { SkillForm } from "./skill-form";
import { DomainOptions, EnabledBadge, LIFECYCLES, Mono, Pager, StageBadge, pct, useDomains, useNum, useSkillName, type SkillMeta, type Usage } from "./shared";

interface LibraryPage { items: SkillMeta[]; total: number; page: number; pageSize: number }

/** Skills Library: search, filter, sort and paginate the global library (and, read-only, workspaces' own skills). */
export function LibraryTab() {
  const { t } = useT();
  const fmt = useDate();
  const num = useNum();
  const nameOf = useSkillName();
  const router = useRouter();
  const params = useSearchParams();
  const { data: domains } = useDomains();
  const [input, setInput] = useState("");
  const [q, setQ] = useState("");
  const [domain, setDomain] = useState("");
  const [lifecycle, setLifecycle] = useState(params.get("lifecycle") ?? "");
  const [enabled, setEnabled] = useState("");
  const [executable, setExecutable] = useState("");
  const [scope, setScope] = useState<"global" | "all">("global");
  const [sort, setSort] = useState("updated:desc");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [release, setRelease] = useState<null | "selected" | "matching">(null);
  useEffect(() => { const id = setTimeout(() => { setQ(input.trim()); setPage(1); }, 300); return () => clearTimeout(id); }, [input]);

  const [sortCol, order] = sort.split(":");
  const qs = new URLSearchParams({ scope, sort: sortCol, order, page: String(page), pageSize: "25" });
  if (q) qs.set("q", q);
  if (domain) qs.set("domain", domain);
  if (lifecycle) qs.set("lifecycle", lifecycle);
  if (enabled) qs.set("enabled", enabled);
  if (executable) qs.set("executable", executable);
  const { data, error, reload } = useApi<LibraryPage>(`/api/admin/skills?${qs}`);
  // Performance hints: one aggregate call for the whole page (30 days, all workspaces).
  const { data: analytics } = useApi<{ perSkill: Usage[] }>("/api/admin/skills/analytics?days=30");
  const usage = useMemo(() => new Map((analytics?.perSkill ?? []).map((u) => [u.key, u])), [analytics]);
  const filter = <T,>(setter: (v: T) => void) => (v: T) => { setter(v); setPage(1); setSelected(new Set()); };
  // Only the owner's own global, non-built-in skills can be released in bulk.
  const releasable = (s: SkillMeta) => !s.workspaceId && !s.builtin;
  const pageKeys = (data?.items ?? []).filter(releasable).map((s) => s.key);
  const allOnPage = pageKeys.length > 0 && pageKeys.every((k) => selected.has(k));
  const toggle = (key: string) => setSelected((cur) => { const n = new Set(cur); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  /** Every releasable skill matching the current filters (all pages). */
  const matchingKeys = async () => {
    const keys: string[] = [];
    for (let pg = 1; pg <= 50; pg++) {
      const q2 = new URLSearchParams(qs); q2.set("scope", "global"); q2.set("page", String(pg)); q2.set("pageSize", "100");
      const r = await api<LibraryPage>(`/api/admin/skills?${q2}`);
      keys.push(...r.items.filter(releasable).map((s) => s.key));
      if (pg * r.pageSize >= r.total) break;
    }
    return keys;
  };

  return (
    <div className="space-y-4" data-testid="skills-library">
      <div className="flex flex-wrap items-end gap-2">
        <div className="relative min-w-[min(100%,16rem)] flex-1">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-fg-3" aria-hidden />
          <Input className="ps-9" aria-label={t("adm.sk.lib.search")} placeholder={t("adm.sk.lib.search")} value={input} onChange={(e) => setInput(e.target.value)} />
        </div>
        {scope === "global" && selected.size > 0 && (
          <Button variant="secondary" icon={<Rocket className="size-4" />} onClick={() => setRelease("selected")} data-testid="release-selected">{t("adm.sk.rel.selected", { n: selected.size })}</Button>
        )}
        {scope === "global" && (lifecycle === "draft" || lifecycle === "review" || lifecycle === "approved") && (data?.total ?? 0) > 0 && (
          <Button variant="secondary" icon={<Rocket className="size-4" />} onClick={() => setRelease("matching")} data-testid="release-matching">{t("adm.sk.rel.matching", { n: data!.total })}</Button>
        )}
        <Button icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>{t("adm.sk.lib.new")}</Button>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Select aria-label={t("adm.sk.lib.domain")} value={domain} onChange={(e) => filter(setDomain)(e.target.value)}>
          <option value="">{t("adm.sk.lib.allDomains")}</option>
          {domains && <DomainOptions nodes={domains.domains} />}
        </Select>
        <Select aria-label={t("adm.sk.lib.lifecycle")} value={lifecycle} onChange={(e) => filter(setLifecycle)(e.target.value)}>
          <option value="">{t("adm.sk.lib.allStages")}</option>
          {LIFECYCLES.map((l) => <option key={l} value={l}>{t(`adm.sk.stage.${l}`)}</option>)}
        </Select>
        <Select aria-label={t("adm.sk.lib.enabled")} value={enabled} onChange={(e) => filter(setEnabled)(e.target.value)}>
          <option value="">{t("adm.sk.lib.anyEnabled")}</option>
          <option value="true">{t("adm.sk.enabled")}</option>
          <option value="false">{t("adm.sk.disabled")}</option>
        </Select>
        <Select aria-label={t("adm.sk.lib.executable")} value={executable} onChange={(e) => filter(setExecutable)(e.target.value)}>
          <option value="">{t("adm.sk.lib.anyType")}</option>
          <option value="true">{t("adm.sk.executable")}</option>
          <option value="false">{t("adm.sk.guidance")}</option>
        </Select>
        <Select aria-label={t("adm.sk.lib.scope")} value={scope} onChange={(e) => filter(setScope)(e.target.value as "global" | "all")}>
          <option value="global">{t("adm.sk.lib.scopeGlobal")}</option>
          <option value="all">{t("adm.sk.lib.scopeAll")}</option>
        </Select>
        <Select aria-label={t("adm.sk.lib.sort")} value={sort} onChange={(e) => setSort(e.target.value)}>
          {["updated:desc", "created:desc", "name:asc", "name:desc", "key:asc"].map((s) => <option key={s} value={s}>{t(`adm.sk.lib.sort.${s.replace(":", "_")}`)}</option>)}
        </Select>
      </div>

      {error ? <ErrorState error={error} onRetry={reload} /> : (
        <Card>
          {!data ? <div className="p-5"><Skeleton className="h-40" /></div> : !data.items.length ? (
            <EmptyState title={t("adm.sk.lib.empty")} description={t("adm.sk.lib.emptyDesc")} />
          ) : (
            <Table>
              <thead><tr>
                {scope === "global" && <Th className="w-8"><input type="checkbox" aria-label={t("adm.sk.rel.selectPage")} checked={allOnPage} disabled={!pageKeys.length}
                  onChange={() => setSelected((cur) => { const n = new Set(cur); for (const k of pageKeys) { if (allOnPage) n.delete(k); else n.add(k); } return n; })} data-testid="select-page" /></Th>}
                <Th>{t("adm.sk.col.skill")}</Th><Th>{t("adm.sk.col.domain")}</Th><Th>{t("adm.sk.col.stage")}</Th><Th>{t("adm.sk.col.version")}</Th>
                <Th>{t("adm.sk.col.status")}</Th><Th>{t("adm.sk.col.perf30")}</Th><Th>{t("adm.sk.col.updated")}</Th>
              </tr></thead>
              <tbody>{data.items.map((s) => {
                const u = usage.get(s.key);
                const href = `/admin-panel/skills/${s.key}${s.workspaceId ? `?workspace=${s.workspaceId}` : ""}`;
                return (
                  <tr key={s.id} data-testid="library-row" data-key={s.key}>
                    {scope === "global" && <Td className="w-8">{releasable(s) && <input type="checkbox" aria-label={t("adm.sk.rel.selectOne", { key: s.key })} checked={selected.has(s.key)} onChange={() => toggle(s.key)} />}</Td>}
                    <Td className="min-w-[14rem]">
                      <Link href={href} className="font-medium text-fg hover:text-accent hover:underline"><bdi>{nameOf(s)}</bdi></Link>
                      <span className="mt-0.5 flex flex-wrap items-center gap-1.5">
                        <Mono className="text-fg-3">{s.key}</Mono>
                        {s.workspaceId && <Badge tone="info">{t("adm.sk.workspaceBadge")}</Badge>}
                        {s.builtin && <Badge>{t("adm.sk.builtin")}</Badge>}
                        {s.executable && <Badge tone="accent">{t("adm.sk.executable")}</Badge>}
                        {!s.builtin && <Badge tone="neutral">{t(`adm.sk.source.${s.source?.kind ?? "authored"}`)}</Badge>}
                      </span>
                      <span className="mt-0.5 line-clamp-1 text-[12px] text-fg-3">{s.summary}</span>
                    </Td>
                    <Td className="text-[12.5px]">{s.domainPath.length ? <Mono>{s.domainPath.join(" › ")}</Mono> : "—"}</Td>
                    <Td><StageBadge stage={s.lifecycle} /></Td>
                    <Td className="whitespace-nowrap text-[12.5px] tabular-nums">{s.activeVersion ? `v${s.activeVersion}` : "—"}{s.latestVersion && s.latestVersion !== s.activeVersion ? <span className="text-fg-3"> · {t("adm.sk.lib.latest", { v: s.latestVersion })}</span> : null}</Td>
                    <Td><EnabledBadge enabled={s.enabled} /></Td>
                    <Td className="whitespace-nowrap text-[12.5px] tabular-nums">
                      {u ? <Link href="/admin-panel/skills?tab=analytics" className="hover:text-accent">{t("adm.sk.lib.perf", { runs: num(u.runs), rate: pct(u.successRate) })}</Link> : <span className="text-fg-3">—</span>}
                    </Td>
                    <Td className="whitespace-nowrap text-[12.5px]">{fmt(s.updatedAt)}</Td>
                  </tr>
                );
              })}</tbody>
            </Table>
          )}
        </Card>
      )}
      {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />}

      <ReleaseDialog open={release !== null} count={release === "matching" ? data?.total ?? 0 : selected.size}
        loadKeys={async () => (release === "matching" ? matchingKeys() : [...selected])}
        onClose={() => setRelease(null)} onDone={() => { setSelected(new Set()); reload(); }} />

      <Dialog open={creating} onClose={() => setCreating(false)} title={t("adm.sk.lib.newTitle")} description={t("adm.sk.lib.newDesc")} size="xl">
        <SkillForm mode="create" onCancel={() => setCreating(false)} onSubmit={async (v) => {
          await api("/api/admin/skills", { body: { key: v.key, content: v.content, contract: v.contract, changeNote: v.changeNote, reason: v.reason } });
          setCreating(false);
          router.push(`/admin-panel/skills/${v.key}?section=governance&created=1`);
        }} />
      </Dialog>
    </div>
  );
}
